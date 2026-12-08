// backend/src/assistant/conversation.service.ts
import { Inject, Injectable, Logger } from '@nestjs/common';
import { assistantActions, neroConversations, neroMessages, whatsappConnections, whatsappInboxEvents, whatsappLinks } from '@gestaonf/database/schema';
import { and, desc, eq, gte, isNull, lt, ne, or } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import type { DbExecutor } from './db-types.js';

export type Conversation = typeof neroConversations.$inferSelect;
export type ConversationRole = 'USER' | 'ASSISTANT' | 'TOOL';
export type ConversationSource = 'TEXT' | 'AUDIO' | 'BUTTON' | 'SYSTEM' | 'MEDIA';
export type CloseReason = 'IDLE' | 'NEW_TOPIC' | 'COMPANY_SWITCH' | 'LINK_REVOKED' | 'TRANSPORT_SWITCH';
export type HistoryItem = { role: ConversationRole; content: string; source: string; createdAt: Date };
export type NewMessage = { role: ConversationRole; content: string; source?: ConversationSource; inboxEventId?: string | null; outboundMessageId?: string | null };
type LinkRef = { id: string; userId: string };
type CompanyRef = { companyId: string; companyLinkId: string };

function positiveNumber(name: string, fallback: number) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const idleMs = () => positiveNumber('NERO_CONVERSATION_IDLE_MIN', 60) * 60_000;
const historyLimit = () => positiveNumber('NERO_HISTORY_LIMIT', 30);
const scopeOf = (eligible: readonly CompanyRef[]) => [...new Set(eligible.map((item) => item.companyLinkId))].sort();
// A origem pode ser redigida depois do append, antes da próxima varredura das mensagens.
const currentOrigin = () => or(isNull(neroMessages.inboxEventId), and(
  isNull(whatsappInboxEvents.redactedAt), gte(whatsappInboxEvents.receivedAt, new Date(Date.now() - 30 * 86_400_000)),
));

@Injectable()
export class ConversationService {
  private readonly logger = new Logger(ConversationService.name);

  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  private async openOf(linkId: string) {
    const [open] = await this.database.db.select().from(neroConversations)
      .where(and(eq(neroConversations.linkId, linkId), ne(neroConversations.status, 'CLOSED'))).limit(1);
    return open ?? null;
  }

  /** Geração vigente da conexão do vínculo. Nula para uma conexão que nunca foi ativada. */
  private async activationOf(linkId: string) {
    const [connection] = await this.database.db.select({ activationId: whatsappConnections.activationId }).from(whatsappLinks)
      .innerJoin(whatsappConnections, eq(whatsappConnections.id, whatsappLinks.connectionId)).where(eq(whatsappLinks.id, linkId)).limit(1);
    return connection?.activationId ?? null;
  }

  async close(conversationId: string, reason: CloseReason, now = new Date(), executor: DbExecutor = this.database.db) {
    await executor.update(neroConversations).set({ status: 'CLOSED', closedAt: now, closedReason: reason, updatedAt: now })
      .where(and(eq(neroConversations.id, conversationId), ne(neroConversations.status, 'CLOSED')));
  }

  /** A conversa nasce ativa e sem trava de empresa. O foco só existe de início quando há uma empresa elegível. */
  async open(link: LinkRef, eligible: CompanyRef[], now = new Date()) {
    // Escopo vazio nunca é gravado: sem empresa elegível não há conversa.
    if (!eligible.length) throw new Error('Conversa sem empresa elegível');
    const focus = eligible.length === 1 ? eligible[0] : null;
    const [created] = await this.database.db.insert(neroConversations).values({
      linkId: link.id, userId: link.userId, activationId: await this.activationOf(link.id), status: 'ACTIVE',
      companyId: focus?.companyId ?? null, companyLinkId: focus?.companyLinkId ?? null, companyScope: scopeOf(eligible), lastActivityAt: now,
    }).onConflictDoNothing().returning();
    if (created) return created;
    const existing = await this.openOf(link.id);
    if (!existing) throw new Error('Conversa não encontrada após conflito');
    return existing;
  }

  /**
   * Retoma a conversa aberta ou abre outra (expiração, troca de ativação, empresa que saiu do escopo).
   * O escopo da conversa acompanha as empresas elegíveis: ampliar mantém a conversa; perder qualquer empresa a fecha.
   */
  async resumeOrOpen(link: LinkRef, eligible: CompanyRef[], now = new Date()) {
    if (!eligible.length) throw new Error('Conversa sem empresa elegível');
    let existing: Conversation | null = await this.openOf(link.id);
    // Conversa de outra geração não continua: a ativação mudou desde que ela foi aberta.
    if (existing && existing.activationId !== await this.activationOf(link.id)) {
      await this.close(existing.id, 'TRANSPORT_SWITCH', now);
      existing = null;
    }
    if (existing && existing.lastActivityAt.getTime() < now.getTime() - idleMs()) {
      await this.close(existing.id, 'IDLE', now);
      existing = null;
    }
    if (existing) {
      const synced = await this.syncScope(existing.id, eligible, now);
      if (synced) return synced;
    }
    return this.open(link, eligible, now);
  }

  /**
   * Alinha o escopo da conversa às empresas elegíveis, sob a trava da linha. Devolve a conversa atualizada, ou nulo se
   * ela foi fechada (perdeu empresa do escopo ou do foco legado). As propostas pendentes são invalidadas no mesmo commit.
   */
  private async syncScope(conversationId: string, eligible: CompanyRef[], now: Date): Promise<Conversation | null> {
    const wanted = scopeOf(eligible);
    return this.database.db.transaction(async (tx) => {
      const [current] = await tx.select().from(neroConversations).where(eq(neroConversations.id, conversationId)).for('update');
      if (!current || current.status === 'CLOSED') return null;
      // Conversa legada, sem escopo: o foco era a única empresa dela.
      const previous = current.companyScope ?? (current.companyLinkId ? [current.companyLinkId] : []);
      const lost = previous.filter((id) => !wanted.includes(id));
      if (lost.length) {
        await this.close(current.id, 'LINK_REVOKED', now, tx);
        await tx.update(assistantActions).set({ status: 'SUPERSEDED', updatedAt: now })
          .where(and(eq(assistantActions.conversationId, current.id), eq(assistantActions.status, 'AWAITING_CONFIRMATION')));
        this.logger.warn({ event: 'nero_company_scope_closed', conversationId: current.id, removedCount: lost.length });
        return null;
      }
      const focus = !current.companyLinkId && eligible.length === 1 ? eligible[0] : null;
      const unchanged = current.status === 'ACTIVE' && !current.companyOptions && !focus
        && current.companyScope?.length === wanted.length && current.companyScope.every((id, index) => id === wanted[index]);
      if (unchanged) return current;
      const [updated] = await tx.update(neroConversations).set({
        status: 'ACTIVE', companyOptions: null, companyScope: wanted, updatedAt: now,
        ...(focus ? { companyId: focus.companyId, companyLinkId: focus.companyLinkId } : {}),
      }).where(eq(neroConversations.id, current.id)).returning();
      return updated;
    });
  }

  /** Foco da conversa: a empresa da última chamada que rodou numa empresa só. É dica e nunca autoriza nada. */
  async setFocus(conversationId: string, company: CompanyRef, executor: DbExecutor = this.database.db) {
    await executor.update(neroConversations).set({ companyId: company.companyId, companyLinkId: company.companyLinkId, updatedAt: new Date() })
      .where(and(eq(neroConversations.id, conversationId), eq(neroConversations.status, 'ACTIVE')));
  }

  async touch(conversationId: string, now = new Date(), executor: DbExecutor = this.database.db) {
    await executor.update(neroConversations).set({ lastActivityAt: now, updatedAt: now }).where(eq(neroConversations.id, conversationId));
  }

  /** Grava falas em ordem: a ordem real vem de `seq` (identidade do banco), não do relógio. */
  async append(conversationId: string, entries: NewMessage[], executor: DbExecutor = this.database.db) {
    const rows = entries.filter((entry) => entry.content.trim()).map((entry) => ({
      conversationId, role: entry.role, content: entry.content.trim(), source: entry.source ?? 'TEXT',
      inboxEventId: entry.inboxEventId ?? null, outboundMessageId: entry.outboundMessageId ?? null,
    }));
    if (rows.length) await executor.insert(neroMessages).values(rows);
  }

  async history(conversationId: string): Promise<HistoryItem[]> {
    const rows = await this.database.db.select({ role: neroMessages.role, content: neroMessages.content, source: neroMessages.source, createdAt: neroMessages.createdAt })
      .from(neroMessages).leftJoin(whatsappInboxEvents, eq(whatsappInboxEvents.id, neroMessages.inboxEventId))
      .where(and(eq(neroMessages.conversationId, conversationId), currentOrigin()))
      .orderBy(desc(neroMessages.seq)).limit(historyLimit());
    return rows.reverse().map((row) => ({ ...row, role: row.role as ConversationRole }));
  }

  /**
   * Textos digitados pelo usuário nesta conversa (Spec Nero XMLs RN17, D7): só a fala cuja entrada do WhatsApp é do tipo
   * texto, com origem ainda válida. A legenda também é gravada como TEXT, mas na entrada da mídia, e fica de fora, assim
   * como áudio transcrito, voto e botão, falas do Nero, saídas de ferramentas e falas sem entrada.
   */
  async typedUserTexts(conversationId: string, executor: DbExecutor = this.database.db): Promise<string[]> {
    const rows = await executor.select({ content: neroMessages.content }).from(neroMessages)
      .innerJoin(whatsappInboxEvents, eq(whatsappInboxEvents.id, neroMessages.inboxEventId))
      .where(and(eq(neroMessages.conversationId, conversationId), eq(neroMessages.role, 'USER'), eq(neroMessages.source, 'TEXT'),
        eq(whatsappInboxEvents.messageType, 'text'), currentOrigin()))
      .orderBy(neroMessages.seq);
    return rows.map((row) => row.content);
  }

  /** Retenção: apaga o conteúdo das conversas mais antigo que o prazo. */
  async purgeOlderThan(days = 30) {
    const limit = new Date(Date.now() - days * 86_400_000);
    const removed = await this.database.db.delete(neroMessages).where(lt(neroMessages.createdAt, limit)).returning({ id: neroMessages.id });
    return removed.length;
  }
}
