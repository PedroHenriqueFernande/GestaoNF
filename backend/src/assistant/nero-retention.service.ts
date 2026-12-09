import { Inject, Injectable } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { actionButtons } from './actions/action-summary.js';
import { ConversationService } from './conversation.service.js';

export const NERO_RETENTION_DAYS = 30;
export const REDACTED_TEXT = '[conteúdo removido após 30 dias]';
const BATCH = 500;
const MAX_BATCHES = 20;
const FINISHED_OUTBOUND = sql`('SENT', 'DELIVERED', 'READ', 'FAILED', 'CANCELED', 'UNKNOWN')`;
const ACTION_ID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const FIXED_BUTTON = sql.join(actionButtons('').map(({ id, title }) => {
  const pattern = `^${id}${ACTION_ID_PATTERN}$`;
  return sql`(button.value->>'id' ~* ${pattern} AND button.value->>'title' = ${title})`;
}), sql` OR `);

export type RetentionReport = {
  messages: number;
  inboxEvents: number;
  requests: number;
  outbound: number;
  runs: number;
  readActions: number;
  writeActions: number;
  stuckOutbound: number;
  nfseFollowups: number;
};

@Injectable()
export class NeroRetentionService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(ConversationService) private readonly conversations: ConversationService,
  ) {}

  /** Cada lote usa uma instrução própria, liberando os locks ao terminar. */
  private async *batches<Row extends Record<string, unknown>>(statement: SQL, maxBatches: number) {
    for (let batch = 0; batch < maxBatches; batch++) {
      const rows = await this.database.db.execute<Row>(statement);
      yield rows;
      if (rows.length < BATCH) break;
    }
  }

  private async countUpdated(statement: SQL, maxBatches: number) {
    let total = 0;
    for await (const rows of this.batches(statement, maxBatches)) total += rows.length;
    return total;
  }

  private async redactActions(cutoff: string, maxBatches: number) {
    const statement = sql`
      UPDATE assistant_actions
      SET arguments = '{}'::jsonb,
          operations = NULL,
          result = CASE WHEN risk_level <> 'READ' AND status = 'EXECUTED'
            THEN jsonb_build_object(
              'labels', coalesce(result->'labels', '[]'::jsonb),
              'entityIds', coalesce(result->'entityIds', '[]'::jsonb)
            )
            ELSE NULL
          END,
          summary_text = CASE WHEN risk_level = 'READ' OR status = 'EXECUTED' THEN summary_text END,
          last_error = CASE WHEN risk_level = 'READ' THEN last_error END,
          failure = CASE
            WHEN risk_level = 'READ' THEN failure
            WHEN status <> 'EXECUTED' AND failure ? 'kind' THEN jsonb_build_object('kind', failure->'kind')
          END,
          updated_at = CASE WHEN status = 'AWAITING_CONFIRMATION' THEN now() ELSE updated_at END,
          status = CASE WHEN status = 'AWAITING_CONFIRMATION' THEN 'EXPIRED' ELSE status END,
          redacted_at = now()
      WHERE id IN (
        SELECT id FROM assistant_actions
        WHERE redacted_at IS NULL AND created_at < ${cutoff}
        ORDER BY created_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED
      )
      RETURNING risk_level
    `;
    let readActions = 0;
    let writeActions = 0;
    for await (const rows of this.batches<{ risk_level: string }>(statement, maxBatches)) {
      const reads = rows.filter((row) => row.risk_level === 'READ').length;
      readActions += reads;
      writeActions += rows.length - reads;
    }
    return { readActions, writeActions };
  }

  async run(options: { now?: Date; maxBatches?: number } = {}): Promise<RetentionReport> {
    const now = options.now ?? new Date();
    const maxBatches = Math.min(options.maxBatches ?? MAX_BATCHES, MAX_BATCHES);
    const cutoff = new Date(now.getTime() - NERO_RETENTION_DAYS * 86_400_000).toISOString();
    const messages = await this.conversations.purgeOlderThan(NERO_RETENTION_DAYS);
    const { readActions, writeActions } = await this.redactActions(cutoff, maxBatches);

    const runs = await this.countUpdated(sql`
      UPDATE assistant_runs SET response_text = NULL, error_message = NULL, redacted_at = now()
      WHERE id IN (
        SELECT id FROM assistant_runs
        WHERE redacted_at IS NULL AND started_at < ${cutoff}
        ORDER BY started_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED
      )
      RETURNING id
    `, maxBatches);

    // O nome do documento vira documento.pdf. O media_id é mantido e expira na Meta em 30 dias.
    const outbound = await this.countUpdated(sql`
      UPDATE whatsapp_outbound_messages
      SET body = ${REDACTED_TEXT},
          document = jsonb_set(document, '{fileName}', '"documento.pdf"'::jsonb),
          interactive = CASE
            WHEN jsonb_typeof(interactive->'buttons') = 'array' THEN jsonb_set(interactive, '{buttons}', (
              SELECT coalesce(jsonb_agg(
                CASE WHEN ${FIXED_BUTTON} THEN button.value
                  ELSE jsonb_set(button.value, '{title}', to_jsonb('Opção ' || button.position || ' removida'))
                END ORDER BY button.position
              ), '[]'::jsonb)
              FROM jsonb_array_elements(interactive->'buttons') WITH ORDINALITY AS button(value, position)
            ))
            ELSE interactive
          END,
          redacted_at = now(),
          updated_at = now()
      WHERE id IN (
        SELECT id FROM whatsapp_outbound_messages
        WHERE redacted_at IS NULL AND created_at < ${cutoff} AND status IN ${FINISHED_OUTBOUND}
        ORDER BY created_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED
      )
      RETURNING id
    `, maxBatches);
    const [stuck] = await this.database.db.execute<{ count: number }>(sql`
      SELECT count(*)::int AS count FROM whatsapp_outbound_messages
      WHERE redacted_at IS NULL AND created_at < ${cutoff} AND status IN ('QUEUED', 'SENDING')
    `);

    const requests = await this.countUpdated(sql`
      UPDATE whatsapp_requests SET message_text = ${REDACTED_TEXT}, conversation = '[]'::jsonb, redacted_at = now(), updated_at = now()
      WHERE id IN (
        SELECT id FROM whatsapp_requests
        WHERE redacted_at IS NULL AND created_at < ${cutoff} AND expires_at < ${now.toISOString()}
        ORDER BY created_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED
      )
      RETURNING id
    `, maxBatches);

    const inboxEvents = await this.countUpdated(sql`
      UPDATE whatsapp_inbox_events SET message_text = NULL, payload = '{}'::jsonb, processing_error = NULL, redacted_at = now()
      WHERE id IN (
        SELECT id FROM whatsapp_inbox_events
        WHERE redacted_at IS NULL AND received_at < ${cutoff}
        ORDER BY received_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED
      )
      RETURNING id
    `, maxBatches);

    // Acompanhamentos fiscais encerrados (Spec Nero NFS-e 8.6): sem dado pessoal, mas sem uso depois do aviso. Pendentes nunca saem daqui.
    const nfseFollowups = await this.countUpdated(sql`
      DELETE FROM nero_nfse_followups
      WHERE id IN (
        SELECT id FROM nero_nfse_followups
        WHERE status <> 'PENDING' AND closed_at < ${cutoff}
        ORDER BY closed_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED
      )
      RETURNING id
    `, maxBatches);

    return { messages, inboxEvents, requests, outbound, runs, readActions, writeActions, stuckOutbound: stuck?.count ?? 0, nfseFollowups };
  }
}
