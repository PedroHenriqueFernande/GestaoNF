// backend/src/assistant/conversation.service.ts
import { Inject, Injectable } from '@nestjs/common';
import { neroConversations, neroMessages, whatsappConnections, whatsappInboxEvents, whatsappLinks } from '@gestaonf/database/schema';
import { and, asc, desc, eq, gte, isNull, lt, ne, or } from 'drizzle-orm';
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
const SELECTION_MEMORY = 'Empresa selecionada para esta conversa.';
// A origem pode ser redigida depois do append, antes da próxima varredura das mensagens.
const currentOrigin = () => or(isNull(neroMessages.inboxEventId), and(
  isNull(whatsappInboxEvents.redactedAt), gte(whatsappInboxEvents.receivedAt, new Date(Date.now() - 30 * 86_400_000)),
));

@Injectable()
export class ConversationService {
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

  async open(link: LinkRef, company: CompanyRef | null, now = new Date()) {
    const [created] = await this.database.db.insert(neroConversations).values({
      linkId: link.id, userId: link.userId, activationId: await this.activationOf(link.id), status: company ? 'ACTIVE' : 'AWAITING_COMPANY',
      companyId: company?.companyId ?? null, companyLinkId: company?.companyLinkId ?? null, lastActivityAt: now,
    }).onConflictDoNothing().returning();
    if (created) return created;
    const existing = await this.openOf(link.id);
    if (!existing) throw new Error('Conversa não encontrada após conflito');
    return existing;
  }

  /** Retoma a conversa aberta ou abre outra (expiração, empresa sem acesso). Uma empresa elegível dispensa a pergunta. */
  async resumeOrOpen(link: LinkRef, eligible: CompanyRef[], now = new Date(), selection: { eventId?: string; defer?: boolean } = {}) {
    let existing: Conversation | null = await this.openOf(link.id);
    // Conversa de outra geração não continua: a ativação mudou desde que ela foi aberta.
    if (existing && existing.activationId !== await this.activationOf(link.id)) {
      await this.close(existing.id, 'TRANSPORT_SWITCH', now);
      existing = null;
    }
    if (existing) {
      if (existing.lastActivityAt.getTime() < now.getTime() - idleMs()) await this.close(existing.id, 'IDLE', now);
      else if (existing.status === 'ACTIVE' && !eligible.some((item) => item.companyLinkId === existing.companyLinkId)) await this.close(existing.id, 'LINK_REVOKED', now);
      else if (existing.status === 'AWAITING_COMPANY' && eligible.length === 1) {
        // O áudio ainda precisa ser transcrito para saber se esta entrada é escolha ou pedido.
        if (selection.defer) return existing;
        const selected = await this.selectCompany(existing.id, eligible[0], selection.eventId);
        return selected ?? existing;
      } else return existing;
    }
    return this.open(link, eligible.length === 1 ? eligible[0] : null, now);
  }

  /** A conversa foi aberta porque a anterior (a mais recente encerrada do vínculo) trocou de empresa. */
  async openedByCompanySwitch(conversation: Pick<Conversation, 'id' | 'linkId'>) {
    const [previous] = await this.database.db.select({ reason: neroConversations.closedReason }).from(neroConversations)
      .where(and(eq(neroConversations.linkId, conversation.linkId), eq(neroConversations.status, 'CLOSED'), ne(neroConversations.id, conversation.id)))
      .orderBy(desc(neroConversations.closedAt)).limit(1);
    return previous?.reason === 'COMPANY_SWITCH';
  }

  async selectCompany(conversationId: string, company: CompanyRef, selectionEventId?: string) {
    return this.database.db.transaction(async (tx) => {
      const [selected] = await tx.update(neroConversations)
        .set({ status: 'ACTIVE', companyId: company.companyId, companyLinkId: company.companyLinkId, lastActivityAt: new Date(), updatedAt: new Date() })
        .where(and(eq(neroConversations.id, conversationId), eq(neroConversations.status, 'AWAITING_COMPANY'))).returning();
      if (selected && selectionEventId) await this.append(conversationId, [{ role: 'TOOL', source: 'SYSTEM',
        content: SELECTION_MEMORY, inboxEventId: selectionEventId }], tx);
      return selected ?? null;
    });
  }

  /** Identifica a entrada que realizou a seleção durável; outros cliques antigos não retomam o pedido. */
  async selectedByEvent(conversationId: string, eventId: string) {
    const [found] = await this.database.db.select({ id: neroMessages.id }).from(neroMessages).where(and(
      eq(neroMessages.conversationId, conversationId), eq(neroMessages.inboxEventId, eventId),
      eq(neroMessages.role, 'TOOL'), eq(neroMessages.source, 'SYSTEM'), eq(neroMessages.content, SELECTION_MEMORY),
    )).limit(1);
    return Boolean(found);
  }

  /** Grava a lista de empresas apresentada (WAHA), no mesmo commit da saída que a mostrou. A escolha por número resolve contra ela. */
  async setCompanyOptions(conversationId: string, options: { position: number; companyLinkId: string }[], executor: DbExecutor = this.database.db) {
    await executor.update(neroConversations).set({ companyOptions: options, updatedAt: new Date() })
      .where(and(eq(neroConversations.id, conversationId), eq(neroConversations.status, 'AWAITING_COMPANY')));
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

  /** Mensagens do usuário após a última resposta do Nero (o pedido em aberto). */
  async trailingUserMessages(conversationId: string) {
    const messages = await this.database.db.select({ message: neroMessages }).from(neroMessages)
      .leftJoin(whatsappInboxEvents, eq(whatsappInboxEvents.id, neroMessages.inboxEventId))
      .where(and(eq(neroMessages.conversationId, conversationId), currentOrigin())).orderBy(asc(neroMessages.seq));
    const rows = messages.map(({ message }) => message);
    const lastAssistant = rows.map((row) => row.role).lastIndexOf('ASSISTANT');
    // O arquivo pertence à empresa em que foi recebido.
    return rows.slice(lastAssistant + 1).filter((row) => row.role === 'USER' && row.source !== 'MEDIA');
  }

  /** Retenção: apaga o conteúdo das conversas mais antigo que o prazo. */
  async purgeOlderThan(days = 30) {
    const limit = new Date(Date.now() - days * 86_400_000);
    const removed = await this.database.db.delete(neroMessages).where(lt(neroMessages.createdAt, limit)).returning({ id: neroMessages.id });
    return removed.length;
  }
}
