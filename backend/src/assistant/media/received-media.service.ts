import { BadRequestException, GoneException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { neroConversations, storedFiles, users, whatsappConnections, whatsappInboxEvents, whatsappLinkCompanies, whatsappLinks } from '@gestaonf/database/schema';
import { and, asc, count, eq, gt, gte, inArray, isNull, max, ne, or, sql } from 'drizzle-orm';
import { DatabaseService } from '../../database/database.module.js';
import { runWithContext } from '../../database/tenant-context.js';
import { FILE_TYPES, maxFileBytes, safeFileName, type FileMime } from '../../files/files.config.js';
import { FileRejected, FilesService, type FileContext } from '../../files/files.service.js';
import { can, NOT_ALLOWED_GUIDANCE } from '../../permissions/actor.js';
import { resolveActor } from '../../permissions/permission-resolver.js';
import { MediaRejectedError } from '../../whatsapp/meta-media.client.js';
import { WahaTransientError } from '../../whatsapp/waha.client.js';
import { WhatsAppMediaService, wahaMediaOf } from '../../whatsapp/whatsapp-media.service.js';
import type { NewMessage } from '../conversation.service.js';
import type { DbExecutor } from '../db-types.js';
import { tenantContextOf, type ExecutionContext } from '../execution-context.js';
import { fileSize } from '../nero-format.js';
import { NERO_RETENTION_DAYS } from '../nero-retention.service.js';

export type InboxEventRow = typeof whatsappInboxEvents.$inferSelect;
/** Contexto de arquivo do Nero: a empresa e o vínculo dela, para conferir o escopo da conversa. */
export type MediaContext = FileContext & { companyLinkId: string };
/** Quais arquivos pendentes guardar na chegada (uma só empresa elegível): só os da rajada (`eventIds`), ou todos se o filtro faltar. */
export type PendingFilter = { eventIds?: readonly string[] };
export type MediaRejection = 'UNSUPPORTED' | 'TOO_LARGE' | 'INVALID' | 'QUOTA' | 'FAILED' | 'STORAGE_DISABLED' | 'TOO_MANY' | 'FORBIDDEN';
type RegistrationRefusal = 'UNSUPPORTED' | 'TOO_MANY';
export type RegisterOutcome = { eventId: string; messages: NewMessage[]; refusal: RegistrationRefusal | null; hasCaption: boolean };
export type StoreOutcome = { eventId: string; ordinal: number; memory: string; refusal: MediaRejection | null; reply?: string; fileId?: string };
export type ResolvedFile = { ordinal: number; storedFileId: string; fileName: string; mimeType: string; sizeBytes: number; pageCount: number | null };
/** Arquivo citado por uma proposta. Pendente (ainda não baixado): sem `storedFileId` e sem tamanho. */
export type FileRef = { ordinal: number; storedFileId: string | null; fileName: string; mimeType: string; sizeBytes: number | null; pageCount: number | null };

/** O arquivo citado não pode ser guardado ou anexado agora; a mensagem vai ao usuário e a confirmação falha sem gravar. */
export class FileUnavailableError extends Error {
  constructor(readonly ordinal: number, message: string) {
    super(message);
    this.name = 'FileUnavailableError';
  }
}
export const OTHER_COMPANY_FILE = (ordinal: number) => `O arquivo ${ordinal} já foi guardado em outra empresa desta conversa. Envie o arquivo de novo para usar aqui.`;
export const DOWNLOAD_FAILED_FILE = (ordinal: number) => `Não consegui baixar o arquivo ${ordinal}. Ele pode ter expirado no WhatsApp. Envie o arquivo de novo e me peça para anexar outra vez.`;
export const RECEIVE_FAILED_FILE = (ordinal: number) => `O arquivo ${ordinal} não pôde ser recebido. Envie de novo, por favor.`;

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

export function describeFileRef(file: FileRef) {
  return file.sizeBytes === null
    ? `${file.fileName} (${file.mimeType === 'application/pdf' ? 'PDF' : 'foto'})`
    : describeStoredFile({ ...file, sizeBytes: file.sizeBytes });
}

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

  /**
   * O remetente só vale com a conversa ativa e a empresa do contexto dentro do escopo dela (ou, em conversa legada sem escopo,
   * igual ao foco), com o vínculo da empresa ativo neste número e usuário. O foco da conversa não decide nada (Spec 6.8).
   */
  private async activeSender(executor: DbExecutor, conversationId: string, ctx: MediaContext) {
    const inScope = or(
      sql`${neroConversations.companyScope} @> ${JSON.stringify(ctx.companyLinkId)}::jsonb`,
      and(isNull(neroConversations.companyScope), eq(neroConversations.companyLinkId, ctx.companyLinkId)),
    );
    const [sender] = await executor.select({
      senderId: whatsappLinks.senderId, connectionId: whatsappLinks.connectionId,
      linkId: whatsappLinks.id, companyLinkId: whatsappLinkCompanies.id,
    }).from(neroConversations)
      .innerJoin(whatsappLinks, eq(whatsappLinks.id, neroConversations.linkId))
      .innerJoin(users, eq(users.id, whatsappLinks.userId))
      .innerJoin(whatsappLinkCompanies, and(
        eq(whatsappLinkCompanies.id, ctx.companyLinkId), eq(whatsappLinkCompanies.linkId, neroConversations.linkId),
        eq(whatsappLinkCompanies.companyId, ctx.companyId), eq(whatsappLinkCompanies.userId, neroConversations.userId),
      ))
      .innerJoin(whatsappConnections, eq(whatsappConnections.id, whatsappLinks.connectionId))
      .where(and(
        eq(neroConversations.id, conversationId), eq(neroConversations.status, 'ACTIVE'), inScope,
        eq(neroConversations.userId, ctx.userId),
        eq(users.status, 'ACTIVE'),
        eq(whatsappLinks.status, 'ACTIVE'), eq(whatsappLinkCompanies.status, 'ACTIVE'), eq(whatsappConnections.status, 'ACTIVE'),
      )).limit(1);
    return sender;
  }

  private async canReceive(ctx: MediaContext) {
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

  /** R1 (Spec RLS 03): a empresa vem do chamador (soleCompany dos vínculos) e o canReceive a confere de novo. */
  async storePending(conversationId: string, ctx: MediaContext, filter: PendingFilter = {}): Promise<StoreOutcome[]> {
    return runWithContext(tenantContextOf(ctx), () => this.storePendingInContext(conversationId, ctx, filter));
  }

  /** Só baixa PENDING; reconstitui recusas duráveis para retomar uma saída interrompida. */
  private async storePendingInContext(conversationId: string, ctx: MediaContext, filter: PendingFilter): Promise<StoreOutcome[]> {
    // Lista vazia é "nenhum", não "todos": só uma lista ausente guarda tudo o que está pendente.
    if (filter.eventIds?.length === 0) return [];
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
      filter.eventIds ? inArray(whatsappInboxEvents.id, [...filter.eventIds]) : undefined,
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

  private async storeOne(conversationId: string, eventId: string, ordinal: number, ctx: MediaContext): Promise<StoreOutcome | null> {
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
    // Permissão, cota e armazenamento são condição da empresa ou do ambiente, não do arquivo: não ficam gravadas no evento (Spec D10).
    const refuse = (reason: 'FORBIDDEN' | 'QUOTA' | 'STORAGE_DISABLED'): StoreOutcome => ({
      eventId, ordinal, refusal: reason, memory: `Arquivo ${ordinal} não foi guardado: ${MEMORY_REASONS[reason]}`,
    });
    if (!await this.canReceive(ctx)) return refuse('FORBIDDEN');
    const [unique] = await db.select({ id: whatsappInboxEvents.id }).from(whatsappInboxEvents).where(and(pending(), unambiguousOrdinal)).limit(1);
    if (!unique) return reject('INVALID', AMBIGUOUS_REPLY);
    if (!this.files.storageEnabled) return refuse('STORAGE_DISABLED');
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
    if (!await this.canReceive(ctx)) return refuse('FORBIDDEN');

    let file: Awaited<ReturnType<FilesService['storeReceivedFile']>>;
    try {
      file = await this.files.storeReceivedFile(ctx, {
        bytes, mimeType: media.mimeType, fileName: displayName(media.mimeType, media.fileName, ordinal), requestKey: `nero:${eventId}`,
      });
    } catch (error) {
      if (error instanceof FileRejected) return error.code === 'QUOTA' || error.code === 'STORAGE_DISABLED' ? refuse(error.code) : reject(error.code);
      this.logger.warn({ event: 'nero_media_store_failed', inboxEventId: eventId, errorType: error instanceof Error ? error.name : 'Unknown' });
      return reject('FAILED');
    }
    if (await this.activeSender(db, conversationId, ctx) && await this.canReceive(ctx)) {
      const [saved] = await db.update(whatsappInboxEvents).set({
        mediaStatus: 'STORED', mediaError: null, storedFileId: file.id,
      }).where(pending()).returning({ id: whatsappInboxEvents.id });
      if (saved) return { eventId, ordinal, refusal: null, fileId: file.id, memory: `Arquivo ${ordinal} guardado: ${describeStoredFile(file)}` };
    }

    // Se a origem venceu ou perdeu acesso durante o PUT, o arquivo não deve entrar no turno nem na lista do site.
    const [recorded] = await db.select({ fileId: whatsappInboxEvents.storedFileId }).from(whatsappInboxEvents)
      .where(eq(whatsappInboxEvents.id, eventId)).limit(1);
    if (recorded?.fileId !== file.id) await this.files.remove(ctx, file.id);
    return null;
  }

  /** Revalida STORED no replay. Com IDs, restringe o turno às mídias da própria rajada (R1: no contexto da empresa). */
  async hasStored(conversationId: string, ctx: MediaContext, eventIds?: readonly string[]): Promise<boolean> {
    return runWithContext(tenantContextOf(ctx), () => this.hasStoredInContext(conversationId, ctx, eventIds));
  }

  private async hasStoredInContext(conversationId: string, ctx: MediaContext, eventIds?: readonly string[]): Promise<boolean> {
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

  /** Evento do arquivo citado, com o arquivo guardado quando é da empresa e do usuário do contexto. */
  private async eventOf(executor: DbExecutor, ctx: ExecutionContext, ordinal: number, sender: { senderId: string; connectionId: string }, cutoff: Date) {
    return executor.select({ event: whatsappInboxEvents, file: storedFiles }).from(whatsappInboxEvents)
      .leftJoin(storedFiles, and(
        eq(storedFiles.id, whatsappInboxEvents.storedFileId),
        eq(storedFiles.companyId, ctx.companyId), eq(storedFiles.createdByUserId, ctx.userId),
        currentMedia(cutoff),
      )).where(and(
        eq(whatsappInboxEvents.mediaConversationId, ctx.conversationId), eq(whatsappInboxEvents.mediaOrdinal, ordinal),
        eq(whatsappInboxEvents.senderId, sender.senderId), eq(whatsappInboxEvents.connectionId, sender.connectionId),
      )).limit(2);
  }

  /**
   * Ensaio de `anexar_arquivo`: valida os arquivos citados sem baixar nada. O pendente (várias empresas) vale se está
   * numerado na conversa, é único, está no prazo e tem tipo aceito; o já guardado vale se é da empresa do contexto.
   */
  async inspect(tx: DbExecutor, ctx: ExecutionContext, ordinals: number[]): Promise<FileRef[]> {
    if (!ordinals.length) return [];
    const missing = (ordinal: number) => new NotFoundException(`Não encontrei o arquivo ${ordinal} nesta conversa`);
    const sender = await this.activeSender(tx, ctx.conversationId, ctx);
    if (!sender || sender.linkId !== ctx.linkId || sender.companyLinkId !== ctx.companyLinkId) throw missing(ordinals[0]);

    const cutoff = mediaCutoff();
    const refs: FileRef[] = [];
    for (const ordinal of ordinals) {
      const matches = await this.eventOf(tx, ctx, ordinal, sender, cutoff);
      if (matches.length > 1) throw new BadRequestException(`O arquivo ${ordinal} não pôde ser identificado; mande de novo`);
      const [found] = matches;
      if (!found) throw missing(ordinal);
      const { event, file } = found;
      if (event.mediaStatus === 'STORED' && event.storedFileId && !file && !event.redactedAt && event.receivedAt >= cutoff) {
        throw new BadRequestException(OTHER_COMPANY_FILE(ordinal));
      }
      const expiredFile = file?.status === 'EXPIRED' || (file && !file.saleId && file.unattachedExpiresAt && file.unattachedExpiresAt <= new Date());
      if (event.redactedAt || event.receivedAt < cutoff || expiredFile) throw new GoneException(`O arquivo ${ordinal} venceu; mande de novo`);
      if (event.mediaStatus === 'PENDING') {
        const media = mediaOf(event);
        if (!media) throw new BadRequestException(MEDIA_REPLIES.UNSUPPORTED);
        refs.push({ ordinal, storedFileId: null, fileName: displayName(media.mimeType, media.fileName, ordinal), mimeType: media.mimeType, sizeBytes: null, pageCount: null });
        continue;
      }
      if (event.mediaStatus === 'REJECTED' || event.mediaStatus === 'FAILED') throw new BadRequestException(RECEIVE_FAILED_FILE(ordinal));
      if (!file || file.status !== 'READY' || event.mediaStatus !== 'STORED') throw new BadRequestException(`O arquivo ${ordinal} não pôde ser guardado`);
      refs.push({ ordinal, storedFileId: file.id, fileName: file.fileName, mimeType: file.mimeType, sizeBytes: file.sizeBytes ?? file.expectedBytes, pageCount: file.pageCount });
    }
    return refs;
  }

  /**
   * Confirmação de `anexar_arquivo`, fora da transação: baixa e guarda na empresa da ação os arquivos ainda pendentes.
   * Um arquivo já guardado nesta empresa é reaproveitado; em outra empresa, a confirmação falha. O `undo` devolve a
   * pendente só o que esta chamada guardou.
   */
  async materialize(ctx: ExecutionContext, ordinals: number[]): Promise<{ undo(): Promise<void> }> {
    const stored: { eventId: string; fileId: string }[] = [];
    const mediaCtx: MediaContext = { companyId: ctx.companyId, companyLinkId: ctx.companyLinkId, userId: ctx.userId };
    const db = this.database.db;
    const lookup = async (ordinal: number) => {
      const sender = await this.activeSender(db, ctx.conversationId, ctx);
      if (!sender || sender.linkId !== ctx.linkId || sender.companyLinkId !== ctx.companyLinkId) throw new FileUnavailableError(ordinal, `Não encontrei o arquivo ${ordinal} nesta conversa`);
      const cutoff = mediaCutoff();
      const matches = await this.eventOf(db, ctx, ordinal, sender, cutoff);
      if (matches.length > 1) throw new FileUnavailableError(ordinal, `O arquivo ${ordinal} não pôde ser identificado; mande de novo`);
      if (!matches[0]) throw new FileUnavailableError(ordinal, `Não encontrei o arquivo ${ordinal} nesta conversa`);
      const { event, file } = matches[0];
      const current = !event.redactedAt && event.receivedAt >= cutoff;
      return { event, file, current };
    };
    // Arquivo já guardado: da empresa do contexto serve; de outra empresa nunca muda de empresa.
    const settled = (ordinal: number, found: Awaited<ReturnType<typeof lookup>>) => {
      if (found.event.mediaStatus !== 'STORED' || !found.current) return false;
      if (found.file?.status === 'READY') return true;
      if (found.event.storedFileId && !found.file) throw new FileUnavailableError(ordinal, OTHER_COMPANY_FILE(ordinal));
      return false;
    };
    try {
      for (const ordinal of ordinals) {
        const found = await lookup(ordinal);
        if (settled(ordinal, found)) continue;
        if (found.event.mediaStatus !== 'PENDING' || !found.current) throw new FileUnavailableError(ordinal, DOWNLOAD_FAILED_FILE(ordinal));
        const outcome = await this.storeOne(ctx.conversationId, found.event.id, ordinal, mediaCtx);
        if (outcome?.refusal === null && outcome.fileId) { stored.push({ eventId: found.event.id, fileId: outcome.fileId }); continue; }
        if (outcome?.refusal) {
          throw new FileUnavailableError(ordinal, outcome.refusal === 'FAILED' ? DOWNLOAD_FAILED_FILE(ordinal) : MEDIA_REPLIES[outcome.refusal]);
        }
        // Corrida perdida: outra confirmação guardou o arquivo antes. Vale se foi nesta empresa.
        if (!settled(ordinal, await lookup(ordinal))) throw new FileUnavailableError(ordinal, DOWNLOAD_FAILED_FILE(ordinal));
      }
    } catch (error) {
      await this.release(ctx, stored);
      throw error;
    }
    return { undo: () => this.release(ctx, stored) };
  }

  /** Devolve a pendente os arquivos que a confirmação guardou e não anexou. O arquivo já anexado fica como está. */
  async release(ctx: FileContext, items: readonly { eventId: string; fileId: string }[]): Promise<void> {
    for (const item of items) {
      const released = await this.database.db.transaction(async (tx) => {
        if (!await this.files.discardUnattachedInTx(tx, ctx, item.fileId)) return false;
        await tx.update(whatsappInboxEvents).set({ mediaStatus: 'PENDING', storedFileId: null, mediaError: null })
          .where(and(eq(whatsappInboxEvents.id, item.eventId), eq(whatsappInboxEvents.storedFileId, item.fileId)));
        return true;
      });
      if (released) this.logger.log({ event: 'nero_media_released', inboxEventId: item.eventId, fileId: item.fileId });
    }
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
        receivedAt: whatsappInboxEvents.receivedAt, storedFileId: whatsappInboxEvents.storedFileId, file: storedFiles,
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
      // Guardado em outra empresa da conversa: o arquivo existe, mas só pode ser anexado lá.
      if (found.status === 'STORED' && found.storedFileId && !found.file && !found.redactedAt && found.receivedAt >= cutoff) {
        throw new NotFoundException(OTHER_COMPANY_FILE(ordinal));
      }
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
