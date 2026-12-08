// backend/src/assistant/documents/waha-pdf-staging.service.ts
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { integrationOutbox, whatsappOutboundMessages, whatsappWahaPdfStaging } from '@gestaonf/database/schema';
import { and, eq, isNotNull, lte, sql } from 'drizzle-orm';
import { DatabaseService } from '../../database/database.module.js';

const MIB = 1024 * 1024;
/** Tetos da Spec. A configuração só pode reduzi-los; ampliá-los exige nova validação de capacidade. */
const MAX_FILE_BYTES = 25 * MIB;
const MAX_TOTAL_BYTES = 250 * MIB;
const FORMAT_VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const BATCH = 100;
const PURGE_AFTER = '30 days';
const FINAL_OUTBOUND = sql`('SENT', 'DELIVERED', 'READ', 'FAILED', 'CANCELED', 'UNKNOWN')`;
export const STAGING_EXPIRED = 'STAGING_EXPIRED';

export type StagingErrorCode = 'CONFIG' | 'TOO_LARGE' | 'CAPACITY' | 'EXPIRED' | 'UNAVAILABLE' | 'KEY_MISMATCH' | 'CORRUPT';

/** Falha do PDF preparado. Só um código fixo: nunca bytes, chave, caminho ou conteúdo. */
export class WahaStagingError extends Error {
  constructor(readonly code: StagingErrorCode) {
    super(`PDF preparado indisponível (${code})`);
    this.name = 'WahaStagingError';
  }
}

export type StagingContext = {
  connectionId: string; environment: 'DEVELOPMENT' | 'PRODUCTION'; activationId: string;
  companyId: string; userId: string; linkId: string; conversationId: string;
};
/** Contexto que o chamador exige ao abrir: o mesmo da saída e do vínculo, nunca o que o registro afirma. */
export type StagingExpectation = Omit<StagingContext, 'environment'> & { outboundMessageId: string };
export type SweepReport = { finished: number; orphans: number; expiredCanceled: number; expiredCleared: number; purged: number };

const limit = (name: string, ceiling: number) => {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, ceiling) : ceiling;
};
/** Teto de um arquivo preparado (PDF ou ZIP): o menor entre NERO_WAHA_PDF_MAX_BYTES e 25 MiB (Spec Nero XMLs RN9). */
export const stagingMaxFileBytes = () => limit('NERO_WAHA_PDF_MAX_BYTES', MAX_FILE_BYTES);

/** `NERO_WAHA_PDF_KEY`: exatamente 32 bytes em base64; `NERO_WAHA_PDF_KEY_ID` identifica a chave. Separadas de e-mail e integração. */
function readKey(): { key: Buffer; keyId: string } {
  const raw = process.env.NERO_WAHA_PDF_KEY?.trim();
  const keyId = process.env.NERO_WAHA_PDF_KEY_ID?.trim();
  if (!raw || !keyId || !/^[A-Za-z0-9._-]{1,64}$/.test(keyId) || !/^[A-Za-z0-9+/]{43}=$/.test(raw)) throw new WahaStagingError('CONFIG');
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new WahaStagingError('CONFIG');
  return { key, keyId };
}

/** Dados autenticados (AAD): o texto cifrado só abre para a identidade e o contexto em que nasceu. */
const aad = (stagingId: string, version: number, context: Pick<StagingContext, 'companyId' | 'userId' | 'linkId' | 'conversationId' | 'activationId'>) =>
  Buffer.from(['nero-waha-pdf', `v${version}`, stagingId, context.companyId, context.userId, context.linkId, context.conversationId, context.activationId].join('|'), 'utf8');

/**
 * Arquivo do Nero (PDF ou ZIP) preparado para o envio WAHA: bytes criptografados no PostgreSQL pelo tempo da saída (uma hora no
 * máximo), recuperáveis por qualquer worker, sem R2. Reserva capacidade por ambiente sob advisory lock, apaga no
 * desfecho e varre expirados e órfãos. Erros e logs só carregam códigos e IDs internos.
 */
@Injectable()
export class WahaPdfStagingService {
  private readonly logger = new Logger(WahaPdfStagingService.name);

  constructor(@Inject(DatabaseService) private readonly database: Pick<DatabaseService, 'db'>) {}

  /** Cifra e guarda o PDF, reservando a capacidade do ambiente na mesma transação. Sem linha em caso de recusa. */
  async stage(context: StagingContext, file: { bytes: Buffer }): Promise<{ stagingId: string }> {
    const maxBytes = stagingMaxFileBytes();
    if (!file.bytes.length || file.bytes.length > maxBytes) throw new WahaStagingError('TOO_LARGE');
    const { key, keyId } = readKey();
    const stagingId = randomUUID();
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aad(stagingId, FORMAT_VERSION, context));
    const encrypted = Buffer.concat([cipher.update(file.bytes), cipher.final()]);
    const payload = Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
    const totalBytes = limit('NERO_WAHA_PDF_TOTAL_BYTES', MAX_TOTAL_BYTES);

    await this.database.db.transaction(async (tx) => {
      // Reserva atômica: a soma lida sob o lock do ambiente já inclui todo PDF que ainda ocupa espaço, em fila ou não.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`nero-waha-pdf:${context.environment}`}, 0))`);
      const [used] = await tx.select({ total: sql<string>`coalesce(sum(${whatsappWahaPdfStaging.sizeBytes}), 0)` }).from(whatsappWahaPdfStaging)
        .where(and(eq(whatsappWahaPdfStaging.environment, context.environment), isNotNull(whatsappWahaPdfStaging.payload)));
      if (Number(used.total) + file.bytes.length > totalBytes) throw new WahaStagingError('CAPACITY');
      await tx.insert(whatsappWahaPdfStaging).values({
        id: stagingId, environment: context.environment, connectionId: context.connectionId, activationId: context.activationId,
        companyId: context.companyId, userId: context.userId, linkId: context.linkId, conversationId: context.conversationId,
        payload, sizeBytes: file.bytes.length, formatVersion: FORMAT_VERSION, keyId, expiresAt: sql`now() + interval '1 hour'`,
      });
    });
    return { stagingId };
  }

  /** Bytes do PDF, só se o registro, a saída e o contexto conferem, dentro do prazo e com a chave que o cifrou. */
  async open(stagingId: string, expected: StagingExpectation): Promise<Buffer> {
    const { key, keyId } = readKey();
    const [row] = await this.database.db.select({
      outboundMessageId: whatsappWahaPdfStaging.outboundMessageId, connectionId: whatsappWahaPdfStaging.connectionId, activationId: whatsappWahaPdfStaging.activationId,
      companyId: whatsappWahaPdfStaging.companyId, userId: whatsappWahaPdfStaging.userId, linkId: whatsappWahaPdfStaging.linkId, conversationId: whatsappWahaPdfStaging.conversationId,
      payload: whatsappWahaPdfStaging.payload, keyId: whatsappWahaPdfStaging.keyId, formatVersion: whatsappWahaPdfStaging.formatVersion,
      expired: sql<boolean>`${whatsappWahaPdfStaging.expiresAt} <= now()`,
    }).from(whatsappWahaPdfStaging).where(eq(whatsappWahaPdfStaging.id, stagingId)).limit(1);
    if (!row || !row.payload || row.formatVersion !== FORMAT_VERSION) throw new WahaStagingError('UNAVAILABLE');
    const sameContext = row.outboundMessageId === expected.outboundMessageId && row.connectionId === expected.connectionId && row.activationId === expected.activationId
      && row.companyId === expected.companyId && row.userId === expected.userId && row.linkId === expected.linkId && row.conversationId === expected.conversationId;
    if (!sameContext) throw new WahaStagingError('UNAVAILABLE');
    if (row.expired) throw new WahaStagingError('EXPIRED');
    if (row.keyId !== keyId) throw new WahaStagingError('KEY_MISMATCH');
    if (row.payload.length <= IV_BYTES + TAG_BYTES) throw new WahaStagingError('CORRUPT');
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, row.payload.subarray(0, IV_BYTES));
      decipher.setAAD(aad(stagingId, row.formatVersion, expected));
      decipher.setAuthTag(row.payload.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      return Buffer.concat([decipher.update(row.payload.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
    } catch {
      // Sem a causa original: nenhuma informação sobre a chave ou o conteúdo.
      throw new WahaStagingError('CORRUPT');
    }
  }

  /** Revalidação barata no momento do despacho: com bytes e dentro do prazo. */
  async isUsable(stagingId: string): Promise<boolean> {
    const [row] = await this.database.db.select({ id: whatsappWahaPdfStaging.id }).from(whatsappWahaPdfStaging)
      .where(and(eq(whatsappWahaPdfStaging.id, stagingId), isNotNull(whatsappWahaPdfStaging.payload), sql`${whatsappWahaPdfStaging.expiresAt} > now()`)).limit(1);
    return Boolean(row);
  }

  /**
   * Varredura (startup do worker e a cada cinco minutos): desfechos com bytes esquecidos, órfãos vencidos, PDFs
   * associados vencidos (encerra a saída ainda não despachada com motivo explícito; se já pode ter sido despachada,
   * só limpa o binário e deixa a tentativa e a reconciliação) e marcas antigas. Seguro contra varreduras simultâneas.
   */
  async sweep(): Promise<SweepReport> {
    const db = this.database.db;
    const report: SweepReport = { finished: 0, orphans: 0, expiredCanceled: 0, expiredCleared: 0, purged: 0 };

    const finished = await db.execute<{ id: string }>(sql`
      UPDATE whatsapp_waha_pdf_staging s SET payload = NULL, cleared_at = now(), cleared_reason = 'OUTCOME'
      FROM whatsapp_outbound_messages m
      WHERE m.id = s.outbound_message_id AND s.payload IS NOT NULL AND m.status IN ${FINAL_OUTBOUND}
      RETURNING s.id`);
    report.finished = finished.length;

    for (;;) {
      const orphans = await db.execute<{ id: string }>(sql`
        UPDATE whatsapp_waha_pdf_staging SET payload = NULL, cleared_at = now(), cleared_reason = 'ORPHAN_EXPIRED'
        WHERE id IN (SELECT id FROM whatsapp_waha_pdf_staging WHERE payload IS NOT NULL AND outbound_message_id IS NULL AND expires_at <= now()
          ORDER BY expires_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
        RETURNING id`);
      report.orphans += orphans.length;
      if (orphans.length < BATCH) break;
    }

    const expired = await db.select({ id: whatsappWahaPdfStaging.id, outboundMessageId: whatsappWahaPdfStaging.outboundMessageId }).from(whatsappWahaPdfStaging)
      .where(and(isNotNull(whatsappWahaPdfStaging.payload), isNotNull(whatsappWahaPdfStaging.outboundMessageId), lte(whatsappWahaPdfStaging.expiresAt, sql`now()`)))
      .orderBy(whatsappWahaPdfStaging.expiresAt).limit(BATCH);
    for (const candidate of expired) {
      const outcome = await this.expireAssociated(candidate.id, candidate.outboundMessageId!);
      if (outcome === 'CANCELED') report.expiredCanceled += 1;
      else if (outcome === 'CLEARED') report.expiredCleared += 1;
    }

    const purged = await db.execute<{ id: string }>(sql`
      DELETE FROM whatsapp_waha_pdf_staging WHERE id IN (SELECT id FROM whatsapp_waha_pdf_staging
        WHERE payload IS NULL AND cleared_at < now() - ${PURGE_AFTER}::interval ORDER BY cleared_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
      RETURNING id`);
    report.purged = purged.length;

    if (report.finished + report.orphans + report.expiredCanceled + report.expiredCleared + report.purged > 0) this.logger.log({ event: 'waha_pdf_staging_sweep', ...report });
    return report;
  }

  /** Ordem de locks igual à do despacho: saída (FOR UPDATE) e depois o PDF. Saída em uso por outro processo fica para o próximo ciclo. */
  private async expireAssociated(stagingId: string, outboundMessageId: string): Promise<'CANCELED' | 'CLEARED' | 'SKIPPED'> {
    return this.database.db.transaction(async (tx) => {
      const [message] = await tx.select({ status: whatsappOutboundMessages.status }).from(whatsappOutboundMessages)
        .where(eq(whatsappOutboundMessages.id, outboundMessageId)).limit(1).for('update', { skipLocked: true });
      if (!message) return 'SKIPPED';
      let canceled = false;
      // Só o que ainda não foi despachado é encerrado. SENDING (despacho possível) mantém a tentativa para a reconciliação.
      if (message.status === 'QUEUED') {
        const [changed] = await tx.update(whatsappOutboundMessages).set({ status: 'CANCELED', failureReason: STAGING_EXPIRED, updatedAt: new Date() })
          .where(and(eq(whatsappOutboundMessages.id, outboundMessageId), eq(whatsappOutboundMessages.status, 'QUEUED'))).returning({ id: whatsappOutboundMessages.id });
        if (changed) {
          canceled = true;
          await tx.update(integrationOutbox).set({ state: 'COMPLETED', completedAt: new Date(), lastError: STAGING_EXPIRED })
            .where(and(eq(integrationOutbox.topic, 'whatsapp.outbound'), eq(integrationOutbox.aggregateId, outboundMessageId), sql`${integrationOutbox.state} IN ('PENDING', 'PUBLISHED')`));
        }
      }
      const cleared = await tx.update(whatsappWahaPdfStaging).set({ payload: null, clearedAt: sql`now()`, clearedReason: 'EXPIRED' })
        .where(and(eq(whatsappWahaPdfStaging.id, stagingId), isNotNull(whatsappWahaPdfStaging.payload), lte(whatsappWahaPdfStaging.expiresAt, sql`now()`))).returning({ id: whatsappWahaPdfStaging.id });
      if (canceled) return 'CANCELED';
      return cleared.length ? 'CLEARED' : 'SKIPPED';
    });
  }
}
