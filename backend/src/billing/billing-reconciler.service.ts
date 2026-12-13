/**
 * Reconciliador (Spec 15, a cada 10 min): cobre o que o webhook e os efeitos deixaram para trás. Consulta o Asaas fora de transação e
 * aplica cada resultado numa transação curta que repete o WHERE de estado (idempotente). Nada é recriado sem consultar antes (Spec 14).
 * Pagamento e autorização encontrados passam pelas mesmas funções do webhook (`applyPayment`, `applyAuthorization`): nenhuma regra é duplicada.
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { EmailsService } from '../emails/emails.service.js';
import { webhookQueuePaused, type AsaasAuthorization, type AsaasClient } from './asaas.client.js';
import { raiseBillingAlert, type BillingAlert } from './billing-alerts.js';
import { retryDates, todayInSaoPaulo } from './billing-calendar.js';
import { enqueueEffect, lockPlan, planEvent } from './billing-clock.js';
import { BillingCheckoutService, insertFallback } from './billing-checkout.service.js';
import { BillingDisabledException } from './billing-errors.js';
import { BillingWebhookService } from './billing-webhook.service.js';
import type { BillingConfig } from './billing.config.js';
import { ASAAS_CLIENT, BILLING_CONFIG } from './billing.tokens.js';

const BATCH = 100;
const MINUTE = 60_000;
const HOUR = 3_600_000;
const STUCK_AFTER = 2 * MINUTE; // Spec 15, item 1: CREATING/UNKNOWN há mais de 2 minutos são consultadas
const FAIL_AFTER = 10 * MINUTE; // sem recurso no Asaas depois de 10 minutos: FAILED
const QR_EXPIRED_FOR = 5 * MINUTE; // item 2
const STALE_AFTER = 6 * HOUR; // item 2
const EXPIRED_WINDOW = 24 * HOUR; // item 2: EXPIRED há menos de 24 h ainda é consultada
const AUTHORIZATION_EVERY = 24 * HOUR; // item 3
const REFUNDING_ALERT_AFTER = 24 * HOUR; // item 5
const INBOX_PENDING_AFTER = 15 * MINUTE; // item 7
const INBOX_RETENTION_DAYS = 180;
const PAID = new Set(['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH']);

type Alertable = Record<string, string | null>;

@Injectable()
export class BillingReconcilerService {
  private readonly logger = new Logger(BillingReconcilerService.name);

  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(ASAAS_CLIENT) private readonly asaas: AsaasClient | null,
    @Inject(BILLING_CONFIG) private readonly config: BillingConfig | null,
    @Inject(EmailsService) private readonly emails: EmailsService,
    @Inject(BillingCheckoutService) private readonly checkouts: BillingCheckoutService,
    @Inject(BillingWebhookService) private readonly webhooks: BillingWebhookService,
  ) {}

  private enabled() {
    if (!this.config || !this.asaas) throw new BillingDisabledException();
    return { config: this.config, asaas: this.asaas };
  }

  /** Os passos seguem a ordem da Spec 15. A falha de um passo (ou de um item) é registrada e não impede os seguintes. */
  async runOnce(now: Date = new Date()): Promise<void> {
    this.enabled();
    const steps: Array<[string, () => Promise<void>]> = [
      ['unknown_authorizations', () => this.unknownAuthorizations(now)],
      ['unknown_charges', () => this.unknownCharges(now)],
      ['open_charges', () => this.openCharges(now)],
      ['authorizations', () => this.authorizationsDaily(now)],
      ['refused_instructions', () => this.refusedInstructions(now)],
      ['stuck_effects_and_refunds', () => this.stuckEffectsAndRefunds(now)],
      ['webhook_queue', () => this.webhookQueue(now)],
      ['inbox', () => this.inbox(now)],
    ];
    for (const [name, step] of steps) {
      try {
        await step();
      } catch (error) {
        this.logger.error({ event: 'billing_reconciler_step_failed', step: name, reason: error instanceof Error ? error.name : 'unknown' });
      }
    }
  }

  private async each<T extends { id: string }>(rows: T[], kind: string, handle: (row: T) => Promise<void>) {
    for (const row of rows) {
      try {
        await handle(row);
      } catch (error) {
        // AsaasUncertain, rede ou conflito: o item fica como está e volta na próxima rodada.
        this.logger.warn({ event: 'billing_reconciler_item_failed', kind, id: row.id, reason: error instanceof Error ? error.name : 'unknown' });
      }
    }
  }

  private alert(alert: BillingAlert, ids: Alertable, dedupeKey: string) {
    return this.database.db.transaction(tx => raiseBillingAlert(tx, this.emails, this.enabled().config.alertEmail, alert, ids, dedupeKey));
  }

  // ---------------------------------------------------------------------------------------------------------------- 1. CREATING e UNKNOWN

  /** Autorização da Jornada 3 sem resposta: procura o `contractId` entre as autorizações do cliente. A cobrança do checkout segue a autorização. */
  private async unknownAuthorizations(now: Date) {
    const { asaas } = this.enabled();
    const rows = await this.database.db.execute<{ id: string; plan_id: string; charge_id: string; contract_id: string; created_at: Date; customer_id: string | null }>(sql`
      SELECT pa.id, pa.plan_id, pa.charge_id, pa.contract_id, pa.created_at, cp.asaas_customer_id AS customer_id
      FROM billing_pix_authorizations pa JOIN company_plans cp ON cp.id = pa.plan_id
      WHERE pa.status IN ('CREATING','UNKNOWN') AND pa.charge_id IS NOT NULL AND pa.created_at < ${new Date(now.getTime() - STUCK_AFTER).toISOString()}
      ORDER BY pa.created_at LIMIT ${BATCH}`);
    await this.each(rows, 'authorization', async row => {
      const customerId = row.customer_id ?? await this.customerOf(row.plan_id);
      const remote = customerId ? (await asaas.listAuthorizations(customerId)).data.find(item => item.contractId === row.contract_id) : undefined;
      if (remote) {
        await this.checkouts.adoptAuthorization(row.charge_id, row.id, remote, now);
        await this.followAuthorization(remote, now);
        return;
      }
      if (now.getTime() - new Date(row.created_at).getTime() >= FAIL_AFTER) await this.failIssue(row.plan_id, row.charge_id, null);
    });
  }

  /** Autorização adotada já pode estar ACTIVE, recusada ou cancelada no Asaas: o webhook correspondente pode ter sido perdido. */
  private async followAuthorization(remote: AsaasAuthorization, now: Date) {
    if (remote.status !== 'CREATED') await this.webhooks.applyAuthorization(remote, now);
  }

  /** O plano guarda o cliente do Asaas; se a criação ficou incerta, ele pode existir lá (consulta por `externalReference`). */
  private async customerOf(planId: string): Promise<string | null> {
    const found = (await this.enabled().asaas.findCustomer(planId)).data[0]?.id ?? null;
    if (found) await this.database.db.execute(sql`UPDATE company_plans SET asaas_customer_id = ${found}, updated_at = now() WHERE id = ${planId} AND asaas_customer_id IS NULL`);
    return found;
  }

  /** Cobrança sem autorização (reserva, FALLBACK): consulta pagamentos pela referência. Cobrança AUTOMATIC com efeito pendente é do efeito. */
  private async unknownCharges(now: Date) {
    const { asaas } = this.enabled();
    const rows = await this.database.db.execute<{ id: string; plan_id: string; kind: string; period_due_date: string; created_at: Date }>(sql`
      SELECT bc.id, bc.plan_id, bc.kind, bc.period_due_date::text, bc.created_at FROM billing_charges bc
      WHERE bc.status IN ('CREATING','UNKNOWN') AND bc.asaas_payment_id IS NULL AND bc.created_at < ${new Date(now.getTime() - STUCK_AFTER).toISOString()}
        AND NOT EXISTS (SELECT 1 FROM billing_pix_authorizations pa WHERE pa.charge_id = bc.id)
        AND NOT EXISTS (SELECT 1 FROM billing_effects e WHERE e.charge_id = bc.id AND e.state = 'PENDING')
      ORDER BY bc.created_at LIMIT ${BATCH}`);
    await this.each(rows, 'charge', async row => {
      const payment = (await asaas.findPayments(row.id)).data[0];
      if (payment) {
        await this.checkouts.adoptPayment(row.id, payment.id);
        if (PAID.has(payment.status)) await this.webhooks.reconcilePayment(payment, now);
        return;
      }
      if (now.getTime() - new Date(row.created_at).getTime() < FAIL_AFTER) return;
      // AUTOMATIC que não existe no Asaas: o período fica em reserva, com uma FALLBACK emitida agora (a agenda não recria nada).
      const fallbackId = await this.failIssue(row.plan_id, row.id, row.kind === 'AUTOMATIC' ? row.period_due_date : null);
      if (fallbackId) await this.checkouts.issueCharge(fallbackId, now);
    });
  }

  /** Sem recurso no Asaas depois de 10 minutos: FAILED (a cobrança e a autorização dela). Com `fallbackPeriod`, a mesma transação põe a FALLBACK do período. */
  private async failIssue(planId: string, chargeId: string, fallbackPeriod: string | null): Promise<string | null> {
    return this.database.db.transaction(async tx => {
      await lockPlan(tx, planId); // plano antes da cobrança
      const failed = await tx.execute<{ id: string }>(sql`UPDATE billing_charges SET status = 'FAILED', last_error = 'not_found_at_asaas', version = version + 1, updated_at = now()
        WHERE id = ${chargeId} AND status IN ('CREATING','UNKNOWN') AND asaas_payment_id IS NULL RETURNING id`);
      await tx.execute(sql`UPDATE billing_pix_authorizations SET status = 'REFUSED', ended_at = now(), updated_at = now() WHERE charge_id = ${chargeId} AND status IN ('CREATING','UNKNOWN')`);
      return failed.length > 0 && fallbackPeriod ? insertFallback(tx, planId, fallbackPeriod) : null;
    });
  }

  // ---------------------------------------------------------------------------------------------------------------- 2. AWAITING_PAYMENT e EXPIRED

  /** Webhook perdido: lê o pagamento no Asaas e aplica. Passado o QR (5 min), não pago, a cobrança vira EXPIRED. */
  private async openCharges(now: Date) {
    const { asaas } = this.enabled();
    const today = todayInSaoPaulo(now);
    const rows = await this.database.db.execute<{ id: string; plan_id: string; status: string; asaas_payment_id: string; qr_expires_at: Date | null }>(sql`
      SELECT bc.id, bc.plan_id, bc.status, bc.asaas_payment_id, bc.qr_expires_at FROM billing_charges bc
      WHERE bc.asaas_payment_id IS NOT NULL AND (
        (bc.status = 'AWAITING_PAYMENT' AND (bc.qr_expires_at <= ${new Date(now.getTime() - QR_EXPIRED_FOR).toISOString()} OR bc.period_due_date <= ${today}
          OR bc.updated_at < ${new Date(now.getTime() - STALE_AFTER).toISOString()}))
        OR (bc.status = 'EXPIRED' AND bc.updated_at > ${new Date(now.getTime() - EXPIRED_WINDOW).toISOString()}))
      ORDER BY bc.updated_at LIMIT ${BATCH}`);
    await this.each(rows, 'open_charge', async row => {
      const payment = await asaas.getPayment(row.asaas_payment_id);
      await this.webhooks.reconcilePayment(payment, now);
      if (row.status !== 'AWAITING_PAYMENT' || PAID.has(payment.status)) return;
      const expired = row.qr_expires_at !== null && new Date(row.qr_expires_at).getTime() <= now.getTime() - QR_EXPIRED_FOR;
      await this.database.db.transaction(async tx => {
        await lockPlan(tx, row.plan_id);
        if (expired) await tx.execute(sql`UPDATE billing_charges SET status = 'EXPIRED', version = version + 1, updated_at = ${now.toISOString()} WHERE id = ${row.id} AND status = 'AWAITING_PAYMENT'`);
        // Consultada e sem novidade: a próxima consulta por inatividade só daqui a 6 h.
        else await tx.execute(sql`UPDATE billing_charges SET updated_at = ${now.toISOString()} WHERE id = ${row.id} AND status = 'AWAITING_PAYMENT'`);
      });
    });
  }

  // ---------------------------------------------------------------------------------------------------------------- 3. autorizações

  /** Autorização ACTIVE, ou CREATED com o QR vencido: uma consulta por dia, aplicando o status atual. */
  private async authorizationsDaily(now: Date) {
    const { asaas } = this.enabled();
    const rows = await this.database.db.execute<{ id: string; asaas_authorization_id: string }>(sql`
      SELECT pa.id, pa.asaas_authorization_id FROM billing_pix_authorizations pa LEFT JOIN billing_charges bc ON bc.id = pa.charge_id
      WHERE pa.asaas_authorization_id IS NOT NULL AND pa.updated_at < ${new Date(now.getTime() - AUTHORIZATION_EVERY).toISOString()}
        AND (pa.status = 'ACTIVE' OR (pa.status = 'CREATED' AND bc.qr_expires_at < ${now.toISOString()}))
      ORDER BY pa.updated_at LIMIT ${BATCH}`);
    await this.each(rows, 'authorization_daily', async row => {
      await this.webhooks.applyAuthorization(await asaas.getAuthorization(row.asaas_authorization_id), now);
      await this.database.db.execute(sql`UPDATE billing_pix_authorizations SET updated_at = ${now.toISOString()} WHERE id = ${row.id}`);
    });
  }

  // ---------------------------------------------------------------------------------------------------------------- 4. instruções recusadas

  /**
   * RN-15: débito recusado sem reintento agendado dentro da janela (D até D+5). "Sem reintento agendado" é: o último agendado (`next_retry_date`) já passou
   * e nenhuma instrução RETRY do Asaas vale hoje ou depois sem ter sido recusada. O reintento do dia só dá resultado ao fim do dia: pedir o seguinte antes
   * disso gastaria uma das 3 tentativas e perderia o D+5.
   */
  private async refusedInstructions(now: Date) {
    const { asaas } = this.enabled();
    const today = todayInSaoPaulo(now);
    const rows = await this.database.db.execute<{ id: string; plan_id: string; period_due_date: string; asaas_payment_id: string; asaas_instruction_id: string | null }>(sql`
      SELECT bc.id, bc.plan_id, bc.period_due_date::text, bc.asaas_payment_id, bc.asaas_instruction_id FROM billing_charges bc
      WHERE bc.kind = 'AUTOMATIC' AND bc.status = 'AWAITING_PAYMENT' AND bc.last_error = 'INSTRUCTION_REFUSED' AND bc.retry_count < 3 AND bc.asaas_payment_id IS NOT NULL
        AND bc.period_due_date <= ${today} AND (bc.next_retry_date IS NULL OR bc.next_retry_date < ${today})
        AND NOT EXISTS (SELECT 1 FROM billing_effects e WHERE e.charge_id = bc.id AND e.type = 'REQUEST_RETRY' AND e.state = 'PENDING')
      ORDER BY bc.period_due_date LIMIT ${BATCH}`);
    await this.each(rows, 'refused_instruction', async row => {
      const next = retryDates(row.period_due_date).find(date => date > today);
      if (!next) return;
      const instructions = (await asaas.findInstructions(row.asaas_payment_id)).data;
      if (instructions.some(item => item.purpose === 'RETRY_AFTER_DUE_DATE' && item.status !== 'REFUSED' && item.dueDate >= today)) return; // reintento de hoje (ou futuro) ainda vale
      const instructionId = row.asaas_instruction_id ?? instructions.find(item => item.purpose !== 'RETRY_AFTER_DUE_DATE')?.id;
      if (!instructionId || (await asaas.getInstruction(instructionId)).status !== 'REFUSED') return;
      await this.database.db.transaction(async tx => {
        await lockPlan(tx, row.plan_id);
        await enqueueEffect(tx, row.plan_id, { chargeId: row.id }, 'REQUEST_RETRY', { instructionId, dueDate: next });
        await tx.execute(sql`UPDATE billing_charges SET next_retry_date = ${next}, asaas_instruction_id = coalesce(asaas_instruction_id, ${instructionId}), updated_at = now() WHERE id = ${row.id}`);
        await planEvent(tx, row.plan_id, row.id, 'RETRY_SCHEDULED', 'SYSTEM', { instructionId, dueDate: next, source: 'reconciler' });
      });
    });
  }

  // ---------------------------------------------------------------------------------------------------------------- 5. alertas

  /** Efeitos FAILED e estornos de duplicidade parados há mais de 24 h. Um alerta por recurso: a chave de deduplicação impede o e-mail repetido. */
  private async stuckEffectsAndRefunds(now: Date) {
    const failed = await this.database.db.execute<{ id: string; plan_id: string; charge_id: string | null; type: string }>(sql`
      SELECT id, plan_id, charge_id, type FROM billing_effects WHERE state = 'FAILED' ORDER BY updated_at DESC LIMIT ${BATCH}`);
    await this.each(failed, 'effect', row => this.alert('billing_effect_failed', { effectId: row.id, planId: row.plan_id, chargeId: row.charge_id, type: row.type }, `effect:${row.id}`));
    const refunding = await this.database.db.execute<{ id: string; plan_id: string; asaas_payment_id: string | null }>(sql`
      SELECT id, plan_id, asaas_payment_id FROM billing_charges
      WHERE status = 'DUPLICATE_REFUNDING' AND updated_at < ${new Date(now.getTime() - REFUNDING_ALERT_AFTER).toISOString()} ORDER BY updated_at LIMIT ${BATCH}`);
    await this.each(refunding, 'refund', row => this.alert('billing_refund_failed', { planId: row.plan_id, chargeId: row.id, asaasId: row.asaas_payment_id }, `refund:${row.id}`));
  }

  // ---------------------------------------------------------------------------------------------------------------- 6. fila de webhook

  /** Depois de 15 falhas o Asaas pausa a fila. O alerta sai na hora e uma vez por dia. */
  private async webhookQueue(now: Date) {
    const configs = (await this.enabled().asaas.webhooks()).data;
    if (webhookQueuePaused(configs)) await this.alert('billing_webhook_queue_paused', {}, `queue:${todayInSaoPaulo(now)}`);
  }

  // ---------------------------------------------------------------------------------------------------------------- 7. inbox

  private async inbox(now: Date) {
    const stuck = await this.database.db.execute<{ id: string; resource_type: string }>(sql`
      SELECT id, resource_type FROM billing_webhook_events
      WHERE state = 'FAILED' OR (state = 'PENDING' AND received_at < ${new Date(now.getTime() - INBOX_PENDING_AFTER).toISOString()})
      ORDER BY received_at DESC LIMIT ${BATCH}`);
    await this.each(stuck, 'inbox', row => this.alert('billing_inbox_stuck', { eventId: row.id, resourceType: row.resource_type }, `inbox:${row.id}`));
    // Retenção: a inbox processada com mais de 180 dias é apagada.
    const cutoff = new Date(now.getTime() - INBOX_RETENTION_DAYS * 24 * HOUR);
    await this.database.db.execute(sql`DELETE FROM billing_webhook_events WHERE state IN ('PROCESSED','IGNORED') AND processed_at < ${cutoff.toISOString()}`);
  }
}
