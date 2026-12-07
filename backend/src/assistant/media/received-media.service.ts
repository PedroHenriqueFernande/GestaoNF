import { BadRequestException, GoneException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { neroConversations, storedFiles, users, whatsappConnections, whatsappInboxEvents, whatsappLinkCompanies, whatsappLinks } from '@gestaonf/database/schema';
import { and, asc, count, eq, gt, gte, inArray, isNull, max, ne, or, sql } from 'drizzle-orm';
import { DatabaseService } from '../../database/database.module.js';
import { FILE_TYPES, maxFileBytes, safeFileName, type FileMime } from '../../files/files.config.js';
import { FileRejected, FilesService, type FileContext } from '../../files/files.service.js';
import { can, NOT_ALLOWED_GUIDANCE } from '../../permissions/actor.js';
import { resolveActor } from '../../permissions/permission-resolver.js';
import { MediaRejectedError } from '../../whatsapp/meta-media.client.js';
import { WahaTransientError } from '../../whatsapp/waha.client.js';
import { WhatsAppMediaService, wahaMediaOf } from '../../whatsapp/whatsapp-media.service.js';
import type { NewMessage } from '../conversation.service.js';
import type { DbExecutor } from '../db-types.js';
import type { ExecutionContext } from '../execution-context.js';
import { fileSize } from '../nero-format.js';
import { NERO_RETENTION_DAYS } from '../nero-retention.service.js';

export type InboxEventRow = typeof whatsappInboxEvents.$inferSelect;
export type MediaRejection = 'UNSUPPORTED' | 'TOO_LARGE' | 'INVALID' | 'QUOTA' | 'FAILED' | 'STORAGE_DISABLED' | 'TOO_MANY' | 'FORBIDDEN';
type RegistrationRefusal = 'UNSUPPORTED' | 'TOO_MANY';
export type RegisterOutcome = { eventId: string; messages: NewMessage[]; refusal: RegistrationRefusal | null; hasCaption: boolean };
export type StoreOutcome = { eventId: string; ordinal: number; memory: string; refusal: MediaRejection | null; reply?: string };
export type ResolvedFile = { ordinal: number; storedFileId: string; fileName: string; mimeType: string; sizeBytes: number; pageCount: number | null };

export const MEDIA_REPLIES: Record<MediaRejection, string> = {
  UNSUPPORTED: 'Consigo guardar só fotos (JPG ou PNG) e arquivos PDF. Pode mandar nesse formato?',
  TOO_LARGE: 'Esse arquivo é grande demais para eu guardar (até 10 MB para fotos e 25 MB para PDF).',
  INVALID: 'Não consegui abrir esse arquivo. Se for PDF, confira se ele não tem senha e mande de novo.',
  QUOTA: 'O espaço de arquivos da empresa está cheio. Remova anexos que não usa no GestãoNF ou fale com o administrador.',
  FAILED: 'Não consegui receber esse arquivo agora. Pode mandar de novo em instantes?',
  STORAGE_DISABLED: 'Ainda não consigo guardar arquivos por aqui. Você pode anexar pelo GestãoNF.',
  TOO_MANY: 'Recebi muitos arquivos de uma vez. Mande os arquivos restantes depois.',
  FORBIDDEN: NOT_ALLOWED_GUIDANCE,
};

const MEMORY_REASONS: Record<MediaRejection, string> = {
  UNSUPPORTED: 'tipo não aceito', TOO_LARGE: 'grande demais', INVALID: 'não abriu ou veio corrompido', QUOTA: 'espaço da empresa cheio',
  FAILED: 'falha ao receber', STORAGE_DISABLED: 'armazenamento indisponível', TOO_MANY: 'excedeu o limite por mensagem', FORBIDDEN: 'usuário sem permissão',
};
const mediaRejection = (reason: string | null): MediaRejection | null => {
  switch (reason) {
    case 'UNSUPPORTED': case 'TOO_LARGE': case 'INVALID': case 'QUOTA': case 'FAILED': case 'STORAGE_DISABLED': case 'TOO_MANY': case 'FORBIDDEN': return reason;
    default: return null;
  }
};
const AMBIGUOUS_REPLY = 'Não consegui identificar esse arquivo. Mande de novo para eu anexar ao pedido.';

const MEDIA_TYPES = ['image', 'document'];
export const isMediaEvent = (event: { messageType: string | null }) => event.messageType === 'image' || event.messageType === 'document';
export const mediaPerTurn = () => {
  const value = Number(process.env.NERO_MEDIA_PER_TURN ?? '10');
  return Number.isInteger(value) && value > 0 ? value : 10;
};

const mediaCutoff = () => new Date(Date.now() - NERO_RETENTION_DAYS * 86_400_000);
const currentMedia = (cutoff = mediaCutoff()) => and(isNull(whatsappInboxEvents.redactedAt), gte(whatsappInboxEvents.receivedAt, cutoff));
const pendingMedia = () => and(eq(whatsappInboxEvents.mediaStatus, 'PENDING'), currentMedia());
// Conta todas as origens, inclusive redigidas: a retenção não pode desfazer uma ambiguidade legada.
const unambiguousOrdinal = sql`NOT EXISTS (SELECT 1 FROM whatsapp_inbox_events duplicate
  WHERE duplicate.media_conversation_id = ${whatsappInboxEvents.mediaConversationId}
    AND duplicate.media_ordinal = ${whatsappInboxEvents.mediaOrdinal}
    AND duplicate.id <> ${whatsappInboxEvents.id})`;
const text = (value: unknown) => typeof value === 'string' ? value.trim() || null : null;

function mediaOf(event: InboxEventRow) {
  // WAHA: a entrada guarda só o tipo e o nome tipados; a legenda é o texto (já sem referência de proposta) da própria entrada.
  const waha = wahaMediaOf(event);
  if (waha) {
    const declared = waha.mimeType?.split(';')[0].trim().toLowerCase();
    const wahaMime = FILE_TYPES.find((mime) => mime === declared);
    return wahaMime ? { mimeType: wahaMime, sha256: null, caption: text(event.messageText), fileName: waha.fileName } : null;
  }
  const body = event.payload[event.messageType ?? ''];
  if (!body || typeof body !== 'object' || !('id' in body) || !('mime_type' in body)) return null;
  const id = text(body.id);
  const declaredType = text(body.mime_type)?.split(';')[0].trim().toLowerCase();
  const mimeType = FILE_TYPES.find((mime) => mime === declaredType);
  if (!id || !mimeType) return null;
  return {
    mimeType,
    sha256: 'sha256' in body ? text(body.sha256) : null,
    caption: 'caption' in body ? text(body.caption) : null,
    fileName: 'filename' in body ? text(body.filename) : null,
  };
}

const displayName = (mime: FileMime, fileName: string | null, ordinal: number) => mime === 'application/pdf'
  ? safeFileName(fileName ?? `arquivo-${ordinal}.pdf`, mime)
  : `foto-${ordinal}.${mime === 'image/png' ? 'png' : 'jpg'}`;

export function describeStoredFile(file: { fileName: string; mimeType: string; sizeBytes: number; pageCount: number | null }) {
  const pages = file.pageCount ? `, ${file.pageCount} ${file.pageCount === 1 ? 'página' : 'páginas'}` : '';
  return `${file.fileName} (${file.mimeType === 'application/pdf' ? `PDF${pages}` : 'foto'}, ${fileSize(file.sizeBytes)})`;
}

@Injectable()
export class ReceivedMediaService {
  private readonly logger = new Logger(ReceivedMediaService.name);

  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(WhatsAppMediaService) private readonly media: WhatsAppMediaService,
    @Inject(FilesService) private readonly files: FilesService,
  ) {}

  private async activeSender(executor: DbExecutor, conversationId: string, ctx: FileContext) {
    const [sender] = await executor.select({
      senderId: whatsappLinks.senderId, connectionId: whatsappLinks.connectionId,
      linkId: whatsappLinks.id, companyLinkId: whatsappLinkCompanies.id,
    }).from(neroConversations)
      .innerJoin(whatsappLinks, eq(whatsappLinks.id, neroConversations.linkId))
      .innerJoin(users, eq(users.id, whatsappLinks.userId))
      .innerJoin(whatsappLinkCompanies, eq(whatsappLinkCompanies.id, neroConversations.companyLinkId))
      .innerJoin(whatsappConnections, eq(whatsappConnections.id, whatsappLinks.connectionId))
      .where(and(
        eq(neroConversations.id, conversationId), eq(neroConversations.status, 'ACTIVE'),
        eq(neroConversations.userId, ctx.userId), eq(neroConversations.companyId, ctx.companyId),
        eq(users.status, 'ACTIVE'),
        eq(whatsappLinks.status, 'ACTIVE'), eq(whatsappLinkCompanies.status, 'ACTIVE'), eq(whatsappConnections.status, 'ACTIVE'),
      )).limit(1);
    return sender;
  }

  private async canReceive(ctx: FileContext) {
    const actor = await resolveActor(this.database.db, ctx.userId, ctx.companyId);
    return !!actor && can(actor, 'sales.attachments_view');
  }

  /** Chamar sob o lock do remetente. As mensagens retornadas são gravadas na mesma transação. */
  async register(tx: DbExecutor, conversationId: string, events: InboxEventRow[]): Promise<RegisterOutcome[]> {
    if (!events.length) return [];
    const [sender] = await tx.select({ senderId: whatsappLinks.senderId, connectionId: whatsappLinks.connectionId })
      .from(neroConversations).innerJoin(whatsappLinks, eq(neroConversations.linkId, whatsappLinks.id))
      .innerJoin(users, eq(users.id, whatsappLinks.userId))
      .where(and(
        eq(neroConversations.id, conversationId), ne(neroConversations.status, 'CLOSED'),
        eq(whatsappLinks.status, 'ACTIVE'), eq(users.status, 'ACTIVE'),
      )).limit(1);
    if (!sender) return [];
    const current = await tx.select().from(whatsappInboxEvents).where(and(
      inArray(whatsappInboxEvents.id, events.map((event) => event.id)),
      eq(whatsappInboxEvents.senderId, sender.senderId), eq(whatsappInboxEvents.connectionId, sender.connectionId),
      inArray(whatsappInboxEvents.messageType, MEDIA_TYPES), currentMedia(),
    )).orderBy(asc(whatsappInboxEvents.receivedAt), asc(whatsappInboxEvents.id)).for('update');

    // O histórico pode ser purgado. Os eventos redigidos continuam reservando seus ordinais.
    const [last] = await tx.select({ ordinal: max(whatsappInboxEvents.mediaOrdinal) }).from(whatsappInboxEvents)
      .where(eq(whatsappInboxEvents.mediaConversationId, conversationId));
    let ordinal = last.ordinal ?? 0;
    let acceptedInTurn = current.filter((event) => event.mediaConversationId === conversationId).length;
    const limit = mediaPerTurn();
    const outcomes: RegisterOutcome[] = [];
    for (const event of current) {
      if (event.mediaConversationId === conversationId) {
        outcomes.push({ eventId: event.id, messages: [], refusal: null, hasCaption: Boolean(mediaOf(event)?.caption) });
        continue;
      }
      // Uma mídia numerada numa conversa anterior não ganha um novo apelido.
      if (event.mediaConversationId !== null) continue;
      if (event.mediaStatus !== null) {
        if (event.mediaError === 'UNSUPPORTED' || event.mediaError === 'TOO_MANY') {
          outcomes.push({ eventId: event.id, messages: [], refusal: event.mediaError, hasCaption: false });
        }
        continue;
      }
      const media = mediaOf(event);
      if (!media || acceptedInTurn >= limit) {
        const refusal = media ? 'TOO_MANY' : 'UNSUPPORTED';
        await tx.update(whatsappInboxEvents).set({ mediaStatus: 'REJECTED', mediaError: refusal }).where(eq(whatsappInboxEvents.id, event.id));
        outcomes.push({ eventId: event.id, messages: [], refusal, hasCaption: false });
        continue;
      }
      ordinal++;
      acceptedInTurn++;
      const name = displayName(media.mimeType, media.fileName, ordinal);
      const messages: NewMessage[] = [{
        role: 'USER', source: 'MEDIA', inboxEventId: event.id,
        content: `[Arquivo ${ordinal} recebido: ${name} (${media.mimeType === 'application/pdf' ? 'PDF' : 'foto'})]`,
      }];
      if (media.caption) messages.push({ role: 'USER', source: 'TEXT', inboxEventId: event.id, content: media.caption });
      await tx.update(whatsappInboxEvents).set({
        mediaStatus: 'PENDING', mediaError: null, mediaConversationId: conversationId, mediaOrdinal: ordinal,
      }).where(eq(whatsappInboxEvents.id, event.id));
      outcomes.push({ eventId: event.id, messages, refusal: null, hasCaption: Boolean(media.caption) });
    }
    return outcomes;
  }

  /** Só baixa PENDING; reconstitui recusas duráveis para retomar uma saída interrompida. */
  async storePending(conversationId: string, ctx: FileContext): Promise<StoreOutcome[]> {
    const db = this.database.db;
    const sender = await this.activeSender(db, conversationId, ctx);
    if (!sender) return [];
    const reservations = await db.select({ ordinal: whatsappInboxEvents.mediaOrdinal, count: count() }).from(whatsappInboxEvents)
      .where(eq(whatsappInboxEvents.mediaConversationId, conversationId)).groupBy(whatsappInboxEvents.mediaOrdinal);
    const ambiguous = new Set(reservations.filter((row) => row.count > 1).map((row) => row.ordinal));
    const pending = await db.select({ eventId: whatsappInboxEvents.id, ordinal: whatsappInboxEvents.mediaOrdinal,
      status: whatsappInboxEvents.mediaStatus, error: whatsappInboxEvents.mediaError })
      .from(whatsappInboxEvents).where(and(
      eq(whatsappInboxEvents.mediaConversationId, conversationId), currentMedia(),
      inArray(whatsappInboxEvents.mediaStatus, ['PENDING', 'REJECTED', 'FAILED']),
      sql`NOT EXISTS (SELECT 1 FROM nero_messages receipt
        JOIN whatsapp_outbound_messages reply ON reply.id = receipt.outbound_message_id
        WHERE receipt.inbox_event_id = ${whatsappInboxEvents.id} AND reply.logical_key LIKE 'nero-media:%')`,
      eq(whatsappInboxEvents.senderId, sender.senderId), eq(whatsappInboxEvents.connectionId, sender.connectionId),
    )).orderBy(asc(whatsappInboxEvents.mediaOrdinal));
    const outcomes: StoreOutcome[] = [];
    for (const { eventId, ordinal, status, error } of pending) {
      if (ordinal === null) continue;
      const refusal = mediaRejection(error);
      if (status !== 'PENDING') {
        if (refusal) outcomes.push({ eventId, ordinal, refusal,
          reply: refusal === 'INVALID' && ambiguous.has(ordinal) ? AMBIGUOUS_REPLY : undefined,
          memory: `Arquivo ${ordinal} não foi guardado: ${MEMORY_REASONS[refusal]}` });
        continue;
      }
      const outcome = await this.storeOne(conversationId, eventId, ordinal, ctx);
      if (outcome) outcomes.push(outcome);
    }
    return outcomes;
  }

  private async storeOne(conversationId: string, eventId: string, ordinal: number, ctx: FileContext): Promise<StoreOutcome | null> {
    const db = this.database.db;
    const sender = await this.activeSender(db, conversationId, ctx);
    if (!sender) return null;
    const pending = () => and(
      eq(whatsappInboxEvents.id, eventId), eq(whatsappInboxEvents.mediaConversationId, conversationId),
      eq(whatsappInboxEvents.mediaOrdinal, ordinal), eq(whatsappInboxEvents.senderId, sender.senderId),
      eq(whatsappInboxEvents.connectionId, sender.connectionId), pendingMedia(),
    );
    const reject = async (reason: MediaRejection, reply?: string) => {
      const [changed] = await db.update(whatsappInboxEvents).set({
        mediaStatus: reason === 'FAILED' ? 'FAILED' : 'REJECTED', mediaError: reason,
      }).where(pending()).returning({ id: whatsappInboxEvents.id });
      return changed ? { eventId, ordinal, refusal: reason, reply,
        memory: `Arquivo ${ordinal} não foi guardado: ${reply ?? MEMORY_REASONS[reason]}` } : null;
    };
    if (!await this.canReceive(ctx)) return reject('FORBIDDEN');
    const [unique] = await db.select({ id: whatsappInboxEvents.id }).from(whatsappInboxEvents).where(and(pending(), unambiguousOrdinal)).limit(1);
    if (!unique) return reject('INVALID', AMBIGUOUS_REPLY);
    if (!this.files.storageEnabled) return reject('STORAGE_DISABLED');
    const [event] = await db.select().from(whatsappInboxEvents).where(pending()).limit(1);
    if (!event) return null;
    const media = mediaOf(event);
    if (!media) return reject('INVALID');

    // Vínculo ativo, permissão, armazenamento e unicidade do apelido já foram conferidos: só agora os bytes são buscados.
    let bytes: Buffer;
    try {
      ({ bytes } = await this.media.download(event, { maxBytes: maxFileBytes(media.mimeType), sha256: media.sha256, mimeType: media.mimeType }));
    } catch (error) {
      if (error instanceof MediaRejectedError) return reject(error.reason);
      this.logger.warn({ event: 'nero_media_download_failed', inboxEventId: eventId, errorType: error instanceof Error ? error.name : 'Unknown', ...(error instanceof WahaTransientError ? { errorCode: error.code } : {}) });
      return reject('FAILED');
    }
    const [current] = await db.select({ id: whatsappInboxEvents.id }).from(whatsappInboxEvents).where(pending()).limit(1);
    if (!current || !await this.activeSender(db, conversationId, ctx)) return null;
    if (!await this.canReceive(ctx)) return reject('FORBIDDEN');

    let file: Awaited<ReturnType<FilesService['storeReceivedFile']>>;
    try {
      file = await this.files.storeReceivedFile(ctx, {
        bytes, mimeType: media.mimeType, fileName: displayName(media.mimeType, media.fileName, ordinal), requestKey: `nero:${eventId}`,
      });
    } catch (error) {
      if (error instanceof FileRejected) return reject(error.code);
      this.logger.warn({ event: 'nero_media_store_failed', inboxEventId: eventId, errorType: error instanceof Error ? error.name : 'Unknown' });
      return reject('FAILED');
    }
    if (await this.activeSender(db, conversationId, ctx) && await this.canReceive(ctx)) {
      const [saved] = await db.update(whatsappInboxEvents).set({
        mediaStatus: 'STORED', mediaError: null, storedFileId: file.id,
      }).where(pending()).returning({ id: whatsappInboxEvents.id });
      if (saved) return { eventId, ordinal, refusal: null, memory: `Arquivo ${ordinal} guardado: ${describeStoredFile(file)}` };
    }

    // Se a origem venceu ou perdeu acesso durante o PUT, o arquivo não deve entrar no turno nem na lista do site.
    const [recorded] = await db.select({ fileId: whatsappInboxEvents.storedFileId }).from(whatsappInboxEvents)
      .where(eq(whatsappInboxEvents.id, eventId)).limit(1);
    if (recorded?.fileId !== file.id) await this.files.remove(ctx, file.id);
    return null;
  }

  /** Revalida STORED no replay. Com IDs, restringe o turno às mídias da própria rajada. */
  async hasStored(conversationId: string, ctx: FileContext, eventIds?: readonly string[]): Promise<boolean> {
    if (eventIds?.length === 0) return false;
    const db = this.database.db;
    const sender = await this.activeSender(db, conversationId, ctx);
    if (!sender || !await this.canReceive(ctx)) return false;
    const [found] = await db.select({ id: storedFiles.id }).from(whatsappInboxEvents)
      .innerJoin(storedFiles, eq(storedFiles.id, whatsappInboxEvents.storedFileId))
      .where(and(
        eq(whatsappInboxEvents.mediaConversationId, conversationId),
        eq(whatsappInboxEvents.senderId, sender.senderId), eq(whatsappInboxEvents.connectionId, sender.connectionId),
        eq(whatsappInboxEvents.mediaStatus, 'STORED'), currentMedia(), unambiguousOrdinal,
        eq(storedFiles.companyId, ctx.companyId), eq(storedFiles.createdByUserId, ctx.userId), eq(storedFiles.status, 'READY'),
        or(isNull(storedFiles.unattachedExpiresAt), gt(storedFiles.unattachedExpiresAt, new Date())),
        eventIds ? inArray(whatsappInboxEvents.id, eventIds) : undefined,
      )).limit(1);
    return !!found;
  }

  /** Resolve os apelidos na transação da proposta, sem renumerar as origens vencidas. */
  async resolve(tx: DbExecutor, ctx: ExecutionContext, ordinals: number[]): Promise<ResolvedFile[]> {
    if (!ordinals.length) return [];
    const missing = (ordinal: number) => new NotFoundException(`Não encontrei o arquivo ${ordinal} nesta conversa`);
    const sender = await this.activeSender(tx, ctx.conversationId, ctx);
    if (!sender || sender.linkId !== ctx.linkId || sender.companyLinkId !== ctx.companyLinkId) throw missing(ordinals[0]);

    const cutoff = mediaCutoff();
    const resolved: ResolvedFile[] = [];
    for (const ordinal of ordinals) {
      const matches = await tx.select({
        status: whatsappInboxEvents.mediaStatus, redactedAt: whatsappInboxEvents.redactedAt,
        receivedAt: whatsappInboxEvents.receivedAt, file: storedFiles,
      }).from(whatsappInboxEvents)
        .leftJoin(storedFiles, and(
          eq(storedFiles.id, whatsappInboxEvents.storedFileId),
          eq(storedFiles.companyId, ctx.companyId), eq(storedFiles.createdByUserId, ctx.userId),
          currentMedia(cutoff),
        )).where(and(
          eq(whatsappInboxEvents.mediaConversationId, ctx.conversationId), eq(whatsappInboxEvents.mediaOrdinal, ordinal),
          eq(whatsappInboxEvents.senderId, sender.senderId), eq(whatsappInboxEvents.connectionId, sender.connectionId),
        )).limit(2);
      if (matches.length > 1) throw new BadRequestException(`O arquivo ${ordinal} não pôde ser identificado; mande de novo`);
      const [found] = matches;
      if (!found) throw missing(ordinal);
      const file = found.status === 'STORED' ? found.file : null;
      const expiredFile = file?.status === 'EXPIRED' || (file && !file.saleId && file.unattachedExpiresAt && file.unattachedExpiresAt <= new Date());
      if (found.redactedAt || found.receivedAt < cutoff || expiredFile) {
        throw new GoneException(`O arquivo ${ordinal} venceu; mande de novo`);
      }
      if (!file || file.status !== 'READY') throw new BadRequestException(`O arquivo ${ordinal} não pôde ser guardado`);
      resolved.push({ ordinal, storedFileId: file.id, fileName: file.fileName, mimeType: file.mimeType, sizeBytes: file.sizeBytes ?? file.expectedBytes, pageCount: file.pageCount });
    }
    return resolved;
  }
}
