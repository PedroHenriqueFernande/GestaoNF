/**
 * Inbox do webhook do Asaas e seu processamento (Spec 8, 9, 14 itens 4 e 5; RN-15, RN-16, RN-27, RN-28).
 * `receive` só grava na inbox. `process(eventId, now)` busca o recurso no Asaas (o corpo do webhook nunca é a verdade) e aplica o efeito local.
 * Toda transição fica sob o lock do plano (plano antes da cobrança). Logs só com `providerEventId` e `eventType`, nunca o corpo.
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { AccountTx } from '../accounts/account-policy.js';
import { DatabaseService } from '../database/database.module.js';
import { EmailsService } from '../emails/emails.service.js';
import { webhookResourceOf, type AsaasAuthorization, type AsaasClient, type AsaasPayment, type WebhookResourceType } from './asaas.client.js';
import { raiseBillingAlert, type BillingAlert } from './billing-alerts.js';
import { accessUntil, autoCancelAt, nextDueAfter, retryDates, todayInSaoPaulo } from './billing-calendar.js';
import { applyPlanClock, enqueueEffect, lockPlan, planEvent } from './billing-clock.js';
import { BillingCheckoutService, insertFallback } from './billing-checkout.service.js';
import { runAsPlanJob } from './billing-context.js';
import { BillingDisabledException } from './billing-errors.js';
import { applyPayment, paymentFactsOf, type PaymentDeps } from './billing-payment.js';
import { titularCancelEndsAt } from './billing-standing.js';
import { planSelect, snapshotOf, type PlanRow } from './billing-views.js';
import type { BillingConfig } from './billing.config.js';
import { ASAAS_CLIENT, BILLING_CONFIG } from './billing.tokens.js';

type ResourceType = WebhookResourceType;
type Outcome = 'PROCESSED' | 'IGNORED';
type InboxEvent = { id: string; provider_event_id: string; event_type: string; resource_type: ResourceType; resource_id: string | null; state: string; attempts: number };
type ChargeRef = { id: string; plan_id: string; kind: string; status: string; period_due_date: string; asaas_payment_id: string | null; retry_count: number };

const MAX_ATTEMPTS = 10;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class BillingWebhookService {
  private readonly logger = new Logger(BillingWebhookService.name);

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
  private deps(actor: PaymentDeps['actor'] = 'WEBHOOK'): PaymentDeps { return { emails: this.emails, alertEmail: this.enabled().config.alertEmail, actor }; }

  /** Grava na inbox e nada mais. Funciona com o billing desligado: os eventos esperam até os workers ligarem. */
  async receive(body: { id: string; event: string; [field: string]: unknown }): Promise<void> {
    const { type, resourceId } = webhookResourceOf(body.event, body);
    await this.database.db.execute(sql`INSERT INTO billing_webhook_events (provider_event_id, event_type, resource_type, resource_id, payload)
      VALUES (${body.id}, ${body.event}, ${type}, ${resourceId}, ${JSON.stringify(body)}::jsonb) ON CONFLICT (provider_event_id) DO NOTHING`);
    this.logger.log({ event: 'billing_webhook_received', providerEventId: body.id, eventType: body.event });
  }

  /** O worker da Etapa 5 chama este método depois de reservar o evento. Idempotente: só age sobre evento PENDING. */
  async process(eventId: string, now: Date = new Date()): Promise<void> {
    this.enabled();
    const [event] = await this.database.db.execute<InboxEvent>(sql`SELECT id, provider_event_id, event_type, resource_type, resource_id, state, attempts
      FROM billing_webhook_events WHERE id = ${eventId}`);
    if (!event || event.state !== 'PENDING') return;
    try {
      const outcome = await this.handle(event, now);
      await this.database.db.execute(sql`UPDATE billing_webhook_events SET state = ${outcome}, processed_at = ${now.toISOString()}, last_error = NULL WHERE id = ${event.id} AND state = 'PENDING'`);
    } catch (error) {
      await this.fail(event, error, now);
    }
  }

  private handle(event: InboxEvent, now: Date): Promise<Outcome> {
    if (event.resource_type === 'OTHER') return Promise.resolve('IGNORED');
    if (!event.resource_id) throw new Error('Evento sem identificador do recurso');
    if (event.resource_type === 'PAYMENT') return this.processPayment(event, event.resource_id, now);
    if (event.resource_type === 'AUTHORIZATION') return this.processAuthorization(event.resource_id, now);
    return this.processInstruction(event.resource_id, now);
  }

  /** Backoff de 2^tentativas minutos, no máximo 60. Na 10ª tentativa a linha vira FAILED e o alerta sai. */
  private async fail(event: InboxEvent, error: unknown, now: Date) {
    const attempts = event.attempts + 1;
    const message = `${error instanceof Error ? error.name : 'Error'}: ${error instanceof Error ? error.message : 'falha desconhecida'}`.slice(0, 500);
    this.logger.warn({ event: 'billing_webhook_failed', providerEventId: event.provider_event_id, eventType: event.event_type, attempts });
    if (attempts >= MAX_ATTEMPTS) {
      await this.database.db.transaction(async tx => {
        await tx.execute(sql`UPDATE billing_webhook_events SET state = 'FAILED', attempts = ${attempts}, last_error = ${message} WHERE id = ${event.id} AND state = 'PENDING'`);
        await raiseBillingAlert(tx, this.emails, this.enabled().config.alertEmail, 'billing_inbox_stuck', { eventId: event.id, resourceType: event.resource_type }, `inbox:${event.id}`);
      });
      return;
    }
    const next = new Date(now.getTime() + Math.min(2 ** attempts, 60) * 60_000);
    await this.database.db.execute(sql`UPDATE billing_webhook_events SET attempts = ${attempts}, next_attempt_at = ${next.toISOString()}, last_error = ${message} WHERE id = ${event.id} AND state = 'PENDING'`);
  }

  private alert(alert: BillingAlert, ids: Record<string, string | null>, dedupe: string) {
    return this.database.db.transaction(tx => raiseBillingAlert(tx, this.emails, this.enabled().config.alertEmail, alert, ids, dedupe));
  }

  // ---------------------------------------------------------------------------------------------------------------- pagamento

  /**
   * Transação sob o lock do plano, no contexto de job da contratação dele (Spec RLS 01, R4; Spec Planos 11.6, E19): applyPayment cria a empresa
   * e o vínculo, e a visão do plano lê accounts e companies, que estão sob RLS.
   */
  private inPlan<T>(planId: string, work: (tx: AccountTx) => Promise<T>): Promise<T> {
    return runAsPlanJob(this.database.db, planId, () => this.database.db.transaction(work));
  }

  private async correlate(payment: AsaasPayment): Promise<ChargeRef | null> {
    const db = this.database.db;
    const columns = sql`SELECT bc.id, bc.plan_id, bc.kind, bc.status, bc.period_due_date::text, bc.asaas_payment_id, bc.retry_count FROM billing_charges bc`;
    const [byPayment] = await db.execute<ChargeRef>(sql`${columns} WHERE bc.asaas_payment_id = ${payment.id}`);
    if (byPayment) return byPayment;
    if (payment.externalReference && UUID.test(payment.externalReference)) {
      const [byReference] = await db.execute<ChargeRef>(sql`${columns} WHERE bc.id = ${payment.externalReference}`);
      if (byReference) return byReference;
    }
    if (payment.pixAutomaticAuthorizationId) {
      const [byAuthorization] = await db.execute<ChargeRef>(sql`${columns} JOIN billing_pix_authorizations pa ON pa.charge_id = bc.id WHERE pa.asaas_authorization_id = ${payment.pixAutomaticAuthorizationId}`);
      if (byAuthorization) return byAuthorization;
    }
    const [byCustomer] = await db.execute<ChargeRef>(sql`${columns} JOIN company_plans cp ON cp.id = bc.plan_id WHERE cp.asaas_customer_id = ${payment.customer}
      AND bc.kind IN ('FIRST','MANUAL') AND bc.status IN ('CREATING','UNKNOWN','AWAITING_PAYMENT') ORDER BY bc.created_at DESC LIMIT 1`);
    return byCustomer ?? null;
  }

  private async processPayment(event: InboxEvent, paymentId: string, now: Date): Promise<Outcome> {
    return this.applyRemotePayment(await this.enabled().asaas.getPayment(paymentId), event.event_type, now, 'WEBHOOK', event.id);
  }

  /** Reconciliador (Spec 15): aplica o pagamento lido no Asaas pela mesma máquina de estados do webhook, com ator SYSTEM. */
  async reconcilePayment(payment: AsaasPayment, now: Date): Promise<void> {
    await this.applyRemotePayment(payment, null, now, 'SYSTEM', null);
  }

  private async applyRemotePayment(payment: AsaasPayment, eventType: string | null, now: Date, actor: PaymentDeps['actor'], eventId: string | null): Promise<Outcome> {
    // DELETED, REFUND_DENIED e PARTIALLY_REFUNDED não mudam o status do pagamento no Asaas: valem pelo nome do evento.
    const key = eventType === 'PAYMENT_DELETED' ? 'DELETED' : eventType === 'PAYMENT_REFUND_DENIED' ? 'REFUND_DENIED'
      : eventType === 'PAYMENT_PARTIALLY_REFUNDED' ? 'PARTIALLY_REFUNDED' : payment.status;
    const charge = await this.correlate(payment);
    if (!charge) {
      if (key === 'CONFIRMED' || key === 'RECEIVED') await this.alert('billing_unmatched_payment', { eventId, asaasId: payment.id }, payment.id);
      return 'IGNORED';
    }
    switch (key) {
      case 'RECEIVED': case 'CONFIRMED': return this.paymentReceived(charge, payment, now, actor);
      case 'DELETED': return this.paymentDeleted(charge, payment);
      case 'REFUNDED': return this.paymentRefunded(charge, payment, now);
      case 'REFUND_DENIED': return this.refundDenied(charge, payment);
      case 'PARTIALLY_REFUNDED': return this.partiallyRefunded(charge, payment);
      default: return this.adoptPayment(charge, payment);
    }
  }

  private async paymentReceived(charge: ChargeRef, payment: AsaasPayment, now: Date, actor: PaymentDeps['actor']): Promise<Outcome> {
    // Pix chega como RECEIVED com paymentDate. CONFIRMED sem data não tem como ser datado (T3): o RECEIVED que vem depois aplica.
    if (payment.status === 'CONFIRMED' && !payment.paymentDate) return 'IGNORED';
    await this.inPlan(charge.plan_id, async tx => {
      await lockPlan(tx, charge.plan_id); // plano antes da cobrança
      let chargeId = charge.id;
      if (!charge.asaas_payment_id) {
        const [holder] = await tx.execute<{ id: string }>(sql`SELECT id FROM billing_charges WHERE asaas_payment_id = ${payment.id}`);
        if (holder) chargeId = holder.id; // outra cobrança já tem esse pagamento: vale a outra
        else await tx.execute(sql`UPDATE billing_charges SET asaas_payment_id = ${payment.id}, version = version + 1, updated_at = now() WHERE id = ${charge.id} AND asaas_payment_id IS NULL`);
      }
      await applyPayment(tx, charge.plan_id, chargeId, paymentFactsOf(payment), now, this.deps(actor));
    });
    return 'PROCESSED';
  }

  private async paymentDeleted(charge: ChargeRef, payment: AsaasPayment): Promise<Outcome> {
    await this.inPlan(charge.plan_id, async tx => {
      await lockPlan(tx, charge.plan_id);
      const forgiven = await tx.execute(sql`UPDATE billing_charges SET status = 'FORGIVEN', version = version + 1, updated_at = now() WHERE id = ${charge.id} AND status = 'FORGIVING' RETURNING id`);
      if (forgiven.length > 0) return;
      const [current] = await tx.execute<{ status: string }>(sql`SELECT status FROM billing_charges WHERE id = ${charge.id}`);
      // Excluída por nós (perdão, cancelamento, troca de QR): nada a fazer. Fora disso, alguém excluiu no painel do Asaas.
      if (!['CANCELED', 'FORGIVEN', 'EXPIRED', 'FAILED'].includes(current.status)) {
        await raiseBillingAlert(tx, this.emails, this.enabled().config.alertEmail, 'billing_unexpected_deletion', { planId: charge.plan_id, chargeId: charge.id, asaasId: payment.id }, payment.id);
      }
    });
    return 'PROCESSED';
  }

  private async paymentRefunded(charge: ChargeRef, payment: AsaasPayment, now: Date): Promise<Outcome> {
    await this.inPlan(charge.plan_id, async tx => {
      await lockPlan(tx, charge.plan_id);
      const [current] = await tx.execute<{ status: string; period_due_date: string }>(sql`SELECT status, period_due_date::text FROM billing_charges WHERE id = ${charge.id} FOR UPDATE`);
      if (['DUPLICATE_REFUNDING', 'REFUND_FAILED'].includes(current.status)) {
        await tx.execute(sql`UPDATE billing_charges SET status = 'REFUNDED', version = version + 1, updated_at = now() WHERE id = ${charge.id}`);
        await planEvent(tx, charge.plan_id, charge.id, 'DUPLICATE_REFUNDED', 'WEBHOOK', { paymentId: payment.id });
      } else if (current.status === 'PAID') {
        await this.undoQuitation(tx, charge, current.period_due_date, payment, now);
      }
    });
    return 'PROCESSED';
  }

  /** RN-28: estorno total de um pagamento que quitou a mensalidade. Só a mais recente desfaz a quitação; as antigas pedem tratamento manual. */
  private async undoQuitation(tx: AccountTx, charge: ChargeRef, period: string, payment: AsaasPayment, now: Date) {
    const [row] = await tx.execute<PlanRow>(sql`${planSelect} WHERE cp.id = ${charge.plan_id}`);
    const [anchor] = await tx.execute<{ anchor_day: number | null }>(sql`SELECT anchor_day FROM company_plans WHERE id = ${charge.plan_id}`);
    const plan = { state: row.state, anchor_day: anchor.anchor_day };
    const [latest] = await tx.execute<{ period: string }>(sql`SELECT max(period_due_date)::text AS period FROM billing_charges WHERE plan_id = ${charge.plan_id} AND status = 'PAID'`);
    const ids = { planId: charge.plan_id, chargeId: charge.id, asaasId: payment.id };
    await tx.execute(sql`UPDATE billing_charges SET status = 'REFUNDED', version = version + 1, updated_at = now() WHERE id = ${charge.id}`);
    if (latest.period !== period || plan.state !== 'ACTIVE' || plan.anchor_day === null) {
      await planEvent(tx, charge.plan_id, charge.id, 'PAYMENT_REFUNDED', 'WEBHOOK', { paymentId: payment.id, periodDueDate: period, undone: false });
      await raiseBillingAlert(tx, this.emails, this.enabled().config.alertEmail, 'billing_refund_on_old_period', ids, payment.id);
      return;
    }
    // Duas mensalidades seguidas sem pagamento (a anterior perdoada e esta estornada): o cancelamento automático volta a valer em D+6 (RN-13).
    const [previous] = await tx.execute<{ period: string }>(sql`SELECT period_due_date::text AS period FROM billing_charges WHERE plan_id = ${charge.plan_id}
      AND status IN ('FORGIVING','FORGIVEN') AND period_due_date < ${period} ORDER BY period_due_date DESC LIMIT 1`);
    const afterForgiven = previous !== undefined && nextDueAfter(plan.anchor_day, previous.period) === period;
    // O fim do acesso depende do pedido do titular (RN-17, com as datas já desfeitas), do perdão anterior (RN-13) ou de nada.
    const undone = accessUntil(period);
    const endsAt = row.cancel_requested_at !== null
      ? titularCancelEndsAt({ ...snapshotOf(row), paidThroughDate: period, currentDueDate: period, accessUntil: undone }, now)
      : afterForgiven ? autoCancelAt(period) : null;
    await tx.execute(sql`UPDATE company_plans SET paid_through_date = ${period}, current_due_date = ${period}, access_until = ${undone.toISOString()},
      ends_at = ${endsAt?.toISOString() ?? null}::timestamptz, version = version + 1, updated_at = now() WHERE id = ${charge.plan_id}`);
    await planEvent(tx, charge.plan_id, charge.id, 'PAYMENT_REFUNDED', 'WEBHOOK', { paymentId: payment.id, periodDueDate: period, undone: true });
    await applyPlanClock(tx, charge.plan_id, now); // a régua por datas vale já: atraso, perdão ou cancelamento
  }

  private async refundDenied(charge: ChargeRef, payment: AsaasPayment): Promise<Outcome> {
    await this.inPlan(charge.plan_id, async tx => {
      await lockPlan(tx, charge.plan_id);
      const denied = await tx.execute(sql`UPDATE billing_charges SET status = 'REFUND_FAILED', version = version + 1, updated_at = now() WHERE id = ${charge.id} AND status = 'DUPLICATE_REFUNDING' RETURNING id`);
      if (denied.length > 0) await raiseBillingAlert(tx, this.emails, this.enabled().config.alertEmail, 'billing_refund_failed', { planId: charge.plan_id, chargeId: charge.id, asaasId: payment.id }, payment.id);
    });
    return 'PROCESSED';
  }

  private async partiallyRefunded(charge: ChargeRef, payment: AsaasPayment): Promise<Outcome> {
    await this.inPlan(charge.plan_id, async tx => {
      await lockPlan(tx, charge.plan_id);
      await planEvent(tx, charge.plan_id, charge.id, 'PAYMENT_REFUNDED', 'WEBHOOK', { paymentId: payment.id, reason: 'partial' });
      await raiseBillingAlert(tx, this.emails, this.enabled().config.alertEmail, 'billing_refund_on_old_period', { planId: charge.plan_id, chargeId: charge.id, asaasId: payment.id }, payment.id);
    });
    return 'PROCESSED';
  }

  /** CREATED, UPDATED, OVERDUE, RESTORED, REFUND_IN_PROGRESS: só adota o pagamento de uma cobrança que ainda não o conhecia. Atraso e bloqueio saem das datas. */
  private async adoptPayment(charge: ChargeRef, payment: AsaasPayment): Promise<Outcome> {
    if (!['CREATING', 'UNKNOWN'].includes(charge.status)) return 'IGNORED';
    await this.inPlan(charge.plan_id, async tx => {
      await lockPlan(tx, charge.plan_id);
      await tx.execute(sql`UPDATE billing_charges SET status = 'AWAITING_PAYMENT', asaas_payment_id = ${payment.id}, version = version + 1, updated_at = now()
        WHERE id = ${charge.id} AND status IN ('CREATING','UNKNOWN') AND asaas_payment_id IS NULL`);
    });
    return 'PROCESSED';
  }

  // ---------------------------------------------------------------------------------------------------------------- autorização

  private async processAuthorization(authorizationId: string, now: Date): Promise<Outcome> {
    return this.applyAuthorization(await this.enabled().asaas.getAuthorization(authorizationId), now);
  }

  /** Aplica o estado lido no Asaas à autorização local. Usado pelo webhook e pelo reconciliador (Spec 15, item 3). */
  async applyAuthorization(remote: AsaasAuthorization, now: Date): Promise<Outcome> {
    const [local] = await this.database.db.execute<{ id: string; plan_id: string }>(sql`SELECT id, plan_id FROM billing_pix_authorizations
      WHERE asaas_authorization_id = ${remote.id} OR contract_id = ${remote.contractId} ORDER BY (asaas_authorization_id = ${remote.id}) DESC NULLS LAST LIMIT 1`);
    if (!local) return 'IGNORED';
    const status = remote.status;
    if (status !== 'ACTIVE' && status !== 'REFUSED' && status !== 'CANCELLED' && status !== 'EXPIRED') return 'IGNORED';
    await this.inPlan(local.plan_id, async tx => {
      await applyPlanClock(tx, local.plan_id, now); // trava o plano
      await tx.execute(sql`UPDATE billing_pix_authorizations SET asaas_authorization_id = ${remote.id}, updated_at = now() WHERE id = ${local.id} AND asaas_authorization_id IS NULL`);
      if (status === 'ACTIVE') await this.authorizationActive(tx, local, now);
      else await this.authorizationEnded(tx, local, status, remote.cancellationReason ?? null, now);
    });
    return 'PROCESSED';
  }

  private async authorizationActive(tx: AccountTx, local: { id: string; plan_id: string }, now: Date) {
    const [plan] = await tx.execute<{ state: string; cancel_requested_at: Date | null; active_authorization_id: string | null }>(sql`SELECT state, cancel_requested_at, active_authorization_id
      FROM company_plans WHERE id = ${local.plan_id}`);
    if (['EXEMPT', 'CANCELED', 'EXPIRED'].includes(plan.state) || plan.cancel_requested_at) {
      await enqueueEffect(tx, local.plan_id, { authorizationId: local.id }, 'CANCEL_AUTHORIZATION');
      return;
    }
    if (plan.active_authorization_id === local.id) return; // evento repetido
    const replaced = await tx.execute<{ id: string }>(sql`UPDATE billing_pix_authorizations SET status = 'CANCELLED', ended_at = ${now.toISOString()}, cancellation_reason = 'REPLACED', updated_at = now()
      WHERE plan_id = ${local.plan_id} AND id <> ${local.id} AND status = 'ACTIVE' RETURNING id`);
    for (const other of replaced) await enqueueEffect(tx, local.plan_id, { authorizationId: other.id }, 'CANCEL_AUTHORIZATION');
    await tx.execute(sql`UPDATE billing_pix_authorizations SET status = 'ACTIVE', activated_at = coalesce(activated_at, ${now.toISOString()}), updated_at = now() WHERE id = ${local.id}`);
    // Vale com o plano ainda PENDING (ACTIVATED antes de PAYMENT_RECEIVED): applyPayment não mexe no debit_mode.
    await tx.execute(sql`UPDATE company_plans SET debit_mode = 'AUTOMATIC', active_authorization_id = ${local.id}, version = version + 1, updated_at = now() WHERE id = ${local.plan_id}`);
    await planEvent(tx, local.plan_id, null, 'AUTOMATIC_DEBIT_STARTED', 'WEBHOOK', { authorizationId: local.id });
  }

  /** RN-16: recusada, cancelada ou expirada. Se era a ativa, o plano volta ao Pix manual. A cobrança nunca é alterada aqui (T8). */
  private async authorizationEnded(tx: AccountTx, local: { id: string; plan_id: string }, status: string, reason: string | null, now: Date) {
    await tx.execute(sql`UPDATE billing_pix_authorizations SET status = ${status}, ended_at = coalesce(ended_at, ${now.toISOString()}),
      cancellation_reason = coalesce(cancellation_reason, ${reason?.slice(0, 80) ?? null}), updated_at = now()
      WHERE id = ${local.id} AND status NOT IN ('REFUSED','CANCELLED','EXPIRED')`);
    const ended = await tx.execute(sql`UPDATE company_plans SET debit_mode = 'MANUAL', active_authorization_id = NULL, version = version + 1, updated_at = now()
      WHERE id = ${local.plan_id} AND active_authorization_id = ${local.id} RETURNING id`);
    if (ended.length > 0) await planEvent(tx, local.plan_id, null, 'AUTOMATIC_DEBIT_ENDED', 'WEBHOOK', { authorizationId: local.id, status, reason });
  }

  // ---------------------------------------------------------------------------------------------------------------- instrução

  private async processInstruction(instructionId: string, now: Date): Promise<Outcome> {
    const instruction = await this.enabled().asaas.getInstruction(instructionId);
    const [charge] = await this.database.db.execute<ChargeRef>(sql`SELECT id, plan_id, kind, status, period_due_date::text, asaas_payment_id, retry_count FROM billing_charges
      WHERE asaas_payment_id = ${instruction.paymentId} AND kind = 'AUTOMATIC'`);
    if (!charge) return 'IGNORED';
    const { outcome, fallbackId } = await this.inPlan(charge.plan_id, async tx => {
      await lockPlan(tx, charge.plan_id);
      await tx.execute(sql`UPDATE billing_charges SET asaas_instruction_id = ${instruction.id}, updated_at = now() WHERE id = ${charge.id} AND asaas_instruction_id IS NULL`);
      const [current] = await tx.execute<{ status: string; retry_count: number }>(sql`SELECT status, retry_count FROM billing_charges WHERE id = ${charge.id} FOR UPDATE`);
      if (instruction.status !== 'REFUSED' || current.status !== 'AWAITING_PAYMENT') return { outcome: 'IGNORED' as Outcome, fallbackId: null };
      const today = todayInSaoPaulo(now);
      if (today >= charge.period_due_date) {
        // Recusa no débito ou no reintento: libera o "Pagar agora" a partir de D+1 e agenda o próximo reintento elegível (RN-15).
        await tx.execute(sql`UPDATE billing_charges SET last_error = 'INSTRUCTION_REFUSED', version = version + 1, updated_at = now() WHERE id = ${charge.id}`);
        const next = current.retry_count < 3 ? retryDates(charge.period_due_date).find(date => date > today) : undefined;
        if (next) {
          await enqueueEffect(tx, charge.plan_id, { chargeId: charge.id }, 'REQUEST_RETRY', { instructionId: instruction.id, dueDate: next });
          await tx.execute(sql`UPDATE billing_charges SET next_retry_date = ${next} WHERE id = ${charge.id}`);
        }
        await planEvent(tx, charge.plan_id, charge.id, 'INSTRUCTION_REFUSED', 'WEBHOOK', { instructionId: instruction.id, retryCount: current.retry_count, nextRetry: next ?? null });
        return { outcome: 'PROCESSED' as Outcome, fallbackId: null };
      }
      // Recusa no agendamento: a cobrança AUTOMATIC cai e entra a reserva (FALLBACK) no mesmo período (Spec 8).
      await tx.execute(sql`UPDATE billing_charges SET status = 'CANCELED', last_error = 'INSTRUCTION_REFUSED', version = version + 1, updated_at = now() WHERE id = ${charge.id}`);
      await enqueueEffect(tx, charge.plan_id, { chargeId: charge.id }, 'DELETE_PAYMENT');
      const fallbackId = await insertFallback(tx, charge.plan_id, charge.period_due_date);
      await planEvent(tx, charge.plan_id, charge.id, 'INSTRUCTION_REFUSED', 'WEBHOOK', { instructionId: instruction.id, scheduling: true });
      return { outcome: 'PROCESSED' as Outcome, fallbackId };
    });
    if (fallbackId) {
      try {
        await this.checkouts.issueCharge(fallbackId, now);
      } catch (error) {
        // A reserva ficou FAILED ou UNKNOWN; o reconciliador e o "Pagar agora" retomam. O evento já cumpriu o seu papel.
        this.logger.warn({ event: 'billing_fallback_issue_failed', chargeId: fallbackId, reason: error instanceof Error ? error.name : 'unknown' });
      }
    }
    return outcome;
  }
}
