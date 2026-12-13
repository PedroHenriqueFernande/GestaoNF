import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { EmailsService } from '../emails/emails.service.js';
import type { AccountTx } from '../accounts/account-policy.js';

export type BillingAlert = 'billing_webhook_queue_paused' | 'billing_unmatched_payment' | 'billing_amount_mismatch' | 'billing_effect_failed'
  | 'billing_refund_failed' | 'billing_inbox_stuck' | 'billing_refund_on_old_period' | 'billing_eligibility_changed' | 'billing_unexpected_payment_date'
  | 'billing_unexpected_deletion' | 'billing_fallback_failed' | 'billing_company_limit_exceeded';
/** Só o que o alerta usa do EmailsService: os testes passam um espião tipado, sem cast. */
export type AlertEmails = Pick<EmailsService, 'enqueueAccountEmailInTx'>;
const logger = new Logger('BillingAlerts');

/**
 * Spec 15: log level=error com ids, mais e-mail para BILLING_ALERT_EMAIL pela outbox, na mesma transação do fato.
 * `dedupeKey` evita um e-mail por repetição: o mesmo alerta do mesmo recurso vira uma única mensagem. Alerta já enfileirado antes não regrava o log,
 * porque o reconciliador reavalia o mesmo recurso a cada 10 minutos.
 */
export async function raiseBillingAlert(tx: AccountTx, emails: AlertEmails, to: string, alert: BillingAlert, ids: Record<string, string | null>, dedupeKey: string) {
  const key = `billing-alert/${alert}/${dedupeKey}`.slice(0, 200);
  const [already] = await tx.execute<{ one: number }>(sql`SELECT 1 AS one FROM email_messages WHERE company_id IS NULL AND request_key = ${key} LIMIT 1`);
  if (already) return;
  logger.error({ event: alert, ...ids });
  const text = `Alerta de cobrança: ${alert}\n${Object.entries(ids).map(([name, value]) => `${name}: ${value ?? '-'}`).join('\n')}`;
  try {
    // Savepoint: falha da outbox (e-mail desligado, chave repetida) nunca desfaz a transição de cobrança. O log acima já registrou o alerta.
    await tx.transaction(inner => emails.enqueueAccountEmailInTx(inner, { purpose: 'BILLING_ALERT', to, key,
      subject: `[GestãoNF] ${alert}`, text, html: `<pre>${text.replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c]!)}</pre>` }));
  } catch {
    logger.error({ event: 'billing_alert_email_failed', alert, ...ids });
  }
}
