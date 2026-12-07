import { Inject, Injectable } from '@nestjs/common';
import { whatsappConnections, whatsappIdentityAliases, whatsappInboxEvents, whatsappLinks } from '@gestaonf/database/schema';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { isInboundExpired } from './inbox-event.js';
import { RESPONSE_WINDOW_MS, isWindowElapsed, wahaDeferMs } from './waha-timing.js';
import { parseDirectChat } from './waha-webhook.js';
import { WahaClient, WahaRejectedError } from './waha.client.js';
import { PROVIDER_DEACTIVATED, WhatsAppConnectionService } from './whatsapp-connection.service.js';
import { aliasLockKey } from './whatsapp-link.service.js';

/** Prazo, desde o recebimento, para comprovar o remetente de uma entrada WAHA. Depois dele a entrada não responde mais. */
export const IDENTITY_RESOLUTION_DEADLINE_MS = RESPONSE_WINDOW_MS;

type InboxRow = typeof whatsappInboxEvents.$inferSelect;
type Tx = Parameters<Parameters<DatabaseService['db']['transaction']>[0]>[0];

/**
 * Comprovação ainda impossível agora (WAHA ou sessão indisponíveis, canal fora da seleção deste processo): a entrada
 * continua `PENDING` e quem chama tenta de novo. A mensagem só carrega um código fixo.
 */
export class IdentityUnavailableError extends Error {
  constructor(readonly code: string) {
    super(`Identidade WAHA indisponível (${code})`);
    this.name = 'IdentityUnavailableError';
  }
}

/** `RESOLVED`: segue ao Nero. `UNRESOLVED`: terminou sem acesso. `CLOSED`: nada a fazer (inexistente, encerrada ou de geração antiga). */
export type ResolveOutcome = 'RESOLVED' | 'UNRESOLVED' | 'CLOSED';

type Proof = { phone: string; lid: string | null; viaAlias: boolean };
type Commit = 'RESOLVED' | 'STALE' | 'ALIAS_CONFLICT';

/**
 * Comprova o remetente de uma entrada WAHA antes de vínculo, rajada e autorização. A chave canônica é o telefone
 * (só dígitos); o endereço do chat da entrada segue guardado à parte e é para onde a resposta vai. O ID `@lid` nunca é
 * lido como telefone: só vale por alias comprovado do vínculo ou pelo mapeamento da sessão autenticada.
 */
@Injectable()
export class WahaIdentityService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(WhatsAppConnectionService) private readonly connections: WhatsAppConnectionService,
    @Inject(WahaClient) private readonly waha: WahaClient,
  ) {}

  async resolveInboxSender(eventId: string, jobActivationId?: string | null): Promise<ResolveOutcome> {
    const [event] = await this.database.db.select().from(whatsappInboxEvents).where(eq(whatsappInboxEvents.id, eventId)).limit(1);
    if (!event || event.processedAt) return 'CLOSED';
    if (event.senderResolution === 'RESOLVED') return 'RESOLVED';
    if (event.senderResolution !== 'PENDING') return 'CLOSED';

    // Entrada de outra geração (ou job de outra geração) não gera efeito nem consulta ao WAHA.
    const generation = jobActivationId !== undefined && jobActivationId !== event.activationId ? 'STALE' : await this.connections.generation(event.connectionId, event.activationId);
    if (generation === 'STALE') { await this.close(event.id, PROVIDER_DEACTIVATED); return 'CLOSED'; }
    if (generation === 'UNAVAILABLE') throw new IdentityUnavailableError('CHANNEL_UNAVAILABLE');
    if (isWindowElapsed(event.receivedAt.getTime())) return this.unresolved(event, 'IDENTITY_EXPIRED', false);
    if (isInboundExpired(event)) { await this.close(event.id, 'INBOUND_EXPIRED'); return 'CLOSED'; }

    const chat = parseDirectChat(event.chatId);
    if (!chat) return this.unresolved(event, 'CHAT_NOT_DIRECT', true);
    if (chat.kind === 'PHONE') return this.commit(event, chat.chatId, { phone: chat.phone, lid: null, viaAlias: false });

    const known = await this.activeAlias(this.database.db, event.connectionId, chat.lid);
    if (known) return this.commit(event, chat.chatId, { phone: known.senderId, lid: chat.lid, viaAlias: true });
    const phone = await this.lookup(chat.lid);
    if (!phone) return this.unresolved(event, 'LID_UNMAPPED', true);
    return this.commit(event, chat.chatId, { phone, lid: chat.lid, viaAlias: false });
  }

  /**
   * Próxima verificação de uma entrada cuja identidade não pôde ser comprovada agora: espera fixa, sem gastar tentativa do
   * job, até o prazo desde o recebimento. `null` quando o prazo venceu ou a entrada já não está pendente.
   */
  async nextAttemptAt(eventId: string): Promise<Date | null> {
    const [event] = await this.database.db.select({ receivedAt: whatsappInboxEvents.receivedAt, processedAt: whatsappInboxEvents.processedAt, senderResolution: whatsappInboxEvents.senderResolution })
      .from(whatsappInboxEvents).where(eq(whatsappInboxEvents.id, eventId)).limit(1);
    if (!event || event.processedAt || event.senderResolution !== 'PENDING') return null;
    const now = Date.now();
    return now < event.receivedAt.getTime() + IDENTITY_RESOLUTION_DEADLINE_MS ? new Date(now + wahaDeferMs()) : null;
  }

  /** Prazo vencido para comprovar a identidade: a entrada termina sem acesso, sem resposta e com dono. */
  async abandon(eventId: string, reason = 'IDENTITY_UNAVAILABLE') {
    await this.database.db.update(whatsappInboxEvents).set({ senderResolution: 'UNRESOLVED', processedAt: new Date(), processingError: reason })
      .where(and(eq(whatsappInboxEvents.id, eventId), eq(whatsappInboxEvents.senderResolution, 'PENDING'), isNull(whatsappInboxEvents.processedAt)));
  }

  /** Sessão autenticada e conta esperada antes de qualquer consulta de LID; `null` quando o WAHA não conhece o LID. */
  private async lookup(lid: string): Promise<string | null> {
    const config = this.connections.config();
    if (config.provider !== 'WAHA') throw new IdentityUnavailableError('CHANNEL_UNAVAILABLE');
    try {
      const session = await this.waha.getSession();
      if (session.status !== 'WORKING' || session.accountId !== config.accountId) throw new IdentityUnavailableError('SESSION_NOT_READY');
      const { pn } = await this.waha.getLid(lid);
      return pn ? pn.replace('@c.us', '') : null;
    } catch (error) {
      if (error instanceof IdentityUnavailableError) throw error;
      // Definitivo (404/400/LID divergente): sem correspondência. O resto é transitório e mantém a entrada PENDING.
      if (error instanceof WahaRejectedError) return null;
      throw new IdentityUnavailableError('WAHA_UNAVAILABLE');
    }
  }

  private activeAlias(executor: Pick<DatabaseService['db'], 'select'>, connectionId: string, lid: string) {
    return executor.select({ aliasId: whatsappIdentityAliases.id, linkId: whatsappIdentityAliases.linkId, senderId: whatsappLinks.senderId })
      .from(whatsappIdentityAliases).innerJoin(whatsappLinks, eq(whatsappLinks.id, whatsappIdentityAliases.linkId))
      .where(and(eq(whatsappIdentityAliases.connectionId, connectionId), eq(whatsappIdentityAliases.aliasChatId, lid),
        eq(whatsappIdentityAliases.status, 'ACTIVE'), eq(whatsappLinks.status, 'ACTIVE'))).limit(1).then((rows) => rows[0] ?? null);
  }

  /**
   * Grava a resolução (toda a rajada pendente do mesmo chat, para o turno nunca ver só parte dela) sob a geração e o
   * estado da entrada. Para LID, o vínculo já confirmado ganha o alias por esse mapeamento; um segundo LID para o mesmo
   * vínculo é conflito e não autoriza.
   */
  private async commit(event: InboxRow, chat: string, proof: Proof): Promise<ResolveOutcome> {
    const result = await this.database.db.transaction(async (tx): Promise<Commit> => {
      const [connection] = await tx.select({ activationId: whatsappConnections.activationId, status: whatsappConnections.status })
        .from(whatsappConnections).where(eq(whatsappConnections.id, event.connectionId)).limit(1).for('share');
      if (!connection || connection.status !== 'ACTIVE' || !connection.activationId || connection.activationId !== event.activationId) return 'STALE';
      if (proof.lid && !await this.bindMapping(tx, event.connectionId, proof.phone, proof.lid, proof.viaAlias)) return 'ALIAS_CONFLICT';
      await tx.update(whatsappInboxEvents).set({ senderId: proof.phone, senderResolution: 'RESOLVED' }).where(this.pendingOfChat(event, chat));
      return 'RESOLVED';
    });
    if (result === 'STALE') { await this.close(event.id, PROVIDER_DEACTIVATED); return 'CLOSED'; }
    if (result === 'ALIAS_CONFLICT') return this.unresolved(event, 'ALIAS_CONFLICT', true);
    return 'RESOLVED';
  }

  private async bindMapping(tx: Tx, connectionId: string, phone: string, lid: string, viaAlias: boolean) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${aliasLockKey(connectionId, lid)}, 0))`);
    const alias = await this.activeAlias(tx, connectionId, lid);
    if (viaAlias) {
      // O alias lido antes da transação precisa continuar valendo para o mesmo telefone; senão a leitura envelheceu.
      if (!alias || alias.senderId !== phone) throw new IdentityUnavailableError('ALIAS_CHANGED');
      return true;
    }
    if (alias) return alias.senderId === phone;
    const [link] = await tx.select({ id: whatsappLinks.id, userId: whatsappLinks.userId }).from(whatsappLinks)
      .where(and(eq(whatsappLinks.connectionId, connectionId), eq(whatsappLinks.senderId, phone), eq(whatsappLinks.status, 'ACTIVE'))).limit(1);
    if (!link) return true; // Sem vínculo (candidato): nada vira alias antes da confirmação.
    const [own] = await tx.select({ id: whatsappIdentityAliases.id }).from(whatsappIdentityAliases)
      .where(and(eq(whatsappIdentityAliases.linkId, link.id), eq(whatsappIdentityAliases.status, 'ACTIVE'))).limit(1);
    if (own) return false; // Outro LID já está ligado a este vínculo: exige revalidação pela confirmação.
    await tx.insert(whatsappIdentityAliases).values({ connectionId, linkId: link.id, userId: link.userId, aliasChatId: lid, source: 'WAHA_MAPPING' });
    return true;
  }

  private pendingOfChat(event: InboxRow, chatId: string) {
    return and(
      eq(whatsappInboxEvents.connectionId, event.connectionId), eq(whatsappInboxEvents.chatId, chatId),
      event.activationId === null ? isNull(whatsappInboxEvents.activationId) : eq(whatsappInboxEvents.activationId, event.activationId),
      eq(whatsappInboxEvents.senderResolution, 'PENDING'), isNull(whatsappInboxEvents.processedAt),
    );
  }

  /** Termina sem acesso. `chatWide` vale para falhas do próprio endereço, que atingem a rajada inteira do chat. */
  private async unresolved(event: InboxRow, code: string, chatWide: boolean): Promise<ResolveOutcome> {
    const where = chatWide && event.chatId ? this.pendingOfChat(event, event.chatId) : and(eq(whatsappInboxEvents.id, event.id), eq(whatsappInboxEvents.senderResolution, 'PENDING'), isNull(whatsappInboxEvents.processedAt));
    await this.database.db.update(whatsappInboxEvents).set({ senderResolution: 'UNRESOLVED', processedAt: new Date(), processingError: code }).where(where);
    return 'UNRESOLVED';
  }

  /** Encerra a entrada (geração antiga) sem decidir a identidade. */
  private async close(eventId: string, code: string) {
    await this.database.db.update(whatsappInboxEvents).set({ processedAt: new Date(), processingError: code })
      .where(and(eq(whatsappInboxEvents.id, eventId), isNull(whatsappInboxEvents.processedAt)));
  }
}
