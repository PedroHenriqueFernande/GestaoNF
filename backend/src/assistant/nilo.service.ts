import { Inject, Injectable } from '@nestjs/common';
import { assistantRuns, integrationOutbox, neroConversations, neroMessages, users, whatsappInboxEvents, whatsappLinks, whatsappOutboundMessages, whatsappSessions } from '@gestaonf/database/schema';
import { and, asc, eq, gte, inArray, isNull, like, lte, or, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { connectionToken, WhatsAppLinkService } from '../whatsapp/whatsapp-link.service.js';
import { WhatsAppOutboundService } from '../whatsapp/whatsapp-outbound.service.js';
import type { OutboundButton } from '../whatsapp/meta-cloud.client.js';
import { ActionService } from './actions/action.service.js';
import { actionButtons, parseActionButton } from './actions/action-summary.js';
import { describeCause } from './actions/error-translator.js';
import { AgentOrchestrator } from './agent-orchestrator.service.js';
import { AUDIO_REPLIES, AudioTranscriptionService } from './audio/audio-transcription.service.js';
import { COMPANY_BUTTON_PREFIX, companyQuestion, findCompanyByName, resolveCompany, type CompanyOption } from './company-selection.js';
import { ConversationService, type Conversation, type NewMessage } from './conversation.service.js';
import type { Tx } from './db-types.js';
import { splitReply } from './documents/document-delivery.js';
import { loadExecutionContext, type ExecutionContext } from './execution-context.js';
import { isMediaEvent, MEDIA_REPLIES, ReceivedMediaService, type MediaRejection } from './media/received-media.service.js';
import { bold, buttonReplyId, withCompanyHeader } from './nero-format.js';
import { NERO_RETENTION_DAYS } from './nero-retention.service.js';
import { NERO_PROMPT_VERSION } from './prompt.js';
import type { OutgoingDocument } from './tools/types.js';

type Event = typeof whatsappInboxEvents.$inferSelect;
type Link = { id: string; userId: string; mode: string };
type MediaRefusal = { eventId: string; refusal: MediaRejection | null; reply?: string };

const OPT_OUT = /^(?:parar(?: todas as mensagens)?|desconectar(?: meu)? whatsapp)$/i;
const CONFIRM_TEXT = /^(?:sim|pode|confirmo|confirma|confirmar|pode (?:gravar|confirmar|lan[cç]ar|salvar))[.!]*$/i;
const CANCEL_TEXT = /^(?:cancela|cancelar|n[aã]o|deixa pra l[aá]|esquece)[.!]*$/i;
const LINK_ACK = /^(?:confirmado|confirmei|j[aá] confirmei|ok|pronto|feito)[.!]*$/i;
const replyKey = (eventId: string) => `nero:${eventId}`;
const eventIds = (events: Event[]) => events.map((event) => event.id);

class ProposalReplyCheckError extends Error {}

const TEXT = {
  unlinked: 'Este número ainda não está vinculado ao GestãoNF. Entre em Nero no sistema, gere o QR Code e envie a mensagem pronta.',
  optOut: 'Este número foi desconectado de todas as suas empresas. Para voltar a usar o Nero, vincule novamente pelo GestãoNF.',
  unsupported: 'Consigo entender texto, áudio, fotos e PDF. Pode mandar assim?',
  noCompany: 'Este número não possui uma empresa vinculada com acesso ativo. Entre em Nero no GestãoNF e vincule a empresa por QR Code.',
  noNeroAccess: 'Seu usuário não tem acesso ao Nero. Fale com o responsável pela conta.',
  pendingLink: 'Para concluir o vínculo, volte ao GestãoNF e confirme o número na tela do Nero.',
  disabled: 'O Nero está temporariamente indisponível. Tente novamente mais tarde ou use o GestãoNF.',
  failure: 'Não consegui concluir agora. Nada foi alterado. Tente novamente em alguns instantes.',
  revoked: 'O acesso a essa empresa foi removido. Me diga de novo o que precisa.',
  stale: 'Essa proposta não está mais disponível. Me diga de novo o que precisa.',
  expired: 'Essa proposta expirou. Quer que eu prepare de novo?',
  already: 'Isso já foi gravado. ✅',
  canceled: 'Cancelado. Nada foi gravado.',
  retry: 'Não consegui gravar agora e nada foi alterado. Toque em Confirmar de novo em instantes.',
  noPending: 'Não há nada aguardando confirmação.',
};

@Injectable()
export class NiloService {
  /** Eventos que já receberam alguma resposta nesta execução: um erro posterior não deve mandar o aviso de falha por cima. */
  private readonly replied = new Set<string>();

  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(WhatsAppLinkService) private readonly links: WhatsAppLinkService,
    @Inject(WhatsAppOutboundService) private readonly outbound: WhatsAppOutboundService,
    @Inject(ConversationService) private readonly conversations: ConversationService,
    @Inject(ActionService) private readonly actions: ActionService,
    @Inject(AgentOrchestrator) private readonly orchestrator: AgentOrchestrator,
    @Inject(AudioTranscriptionService) private readonly audio: AudioTranscriptionService,
    @Inject(ReceivedMediaService) private readonly media: ReceivedMediaService,
  ) {}

  async processInboxEvent(eventId: string) {
    const [event] = await this.database.db.select().from(whatsappInboxEvents).where(eq(whatsappInboxEvents.id, eventId)).limit(1);
    if (!event || event.processedAt) return;
    // Mensagens de um mesmo remetente são processadas em ordem, mesmo com vários workers.
    await this.database.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${event.connectionId + ':' + event.senderId}, 0))`);
      await this.processLockedEvent(eventId);
    });
  }

  private async finish(eventIds: string[], error?: string, executor: Pick<Tx, 'update'> = this.database.db) {
    await executor.update(whatsappInboxEvents).set({
      processedAt: new Date(),
      processingError: error === undefined ? null : sql`CASE WHEN ${whatsappInboxEvents.redactedAt} IS NULL THEN ${error} END`,
    }).where(and(inArray(whatsappInboxEvents.id, eventIds), isNull(whatsappInboxEvents.processedAt)));
  }

  /** Consulta sob o lock do remetente, antes de efeitos do modelo ou de uma nova proposta. */
  private async hasPrimaryReply(eventId: string) {
    const key = replyKey(eventId);
    // Respostas de uma troca gravadas antes da chave comum usavam o sufixo :2.
    const [reply] = await this.database.db.select({ id: whatsappOutboundMessages.id }).from(whatsappOutboundMessages)
      .where(inArray(whatsappOutboundMessages.logicalKey, [key, `${key}:2`])).limit(1);
    return Boolean(reply);
  }

  private async settledInboxEvent(eventId: string) {
    // A transação de saída atualiza o evento. O lock espera um eventual COMMIT ainda em curso.
    const [event] = await this.database.db.select({ processedAt: whatsappInboxEvents.processedAt }).from(whatsappInboxEvents)
      .where(eq(whatsappInboxEvents.id, eventId)).for('share');
    if (!event) throw new Error('Evento indisponível para verificar a resposta');
    return event;
  }

  /** A transação de saída pode ter sido confirmada mesmo quando a conexão perdeu a resposta do COMMIT. */
  private async hasProposalReply(eventId: string, conversationId: string, actionId: string) {
    try {
      await this.settledInboxEvent(eventId);
      const [reply] = await this.database.db.select({ interactive: whatsappOutboundMessages.interactive }).from(whatsappOutboundMessages)
        .innerJoin(integrationOutbox, and(eq(integrationOutbox.aggregateId, whatsappOutboundMessages.id), eq(integrationOutbox.topic, 'whatsapp.outbound')))
        .where(and(eq(whatsappOutboundMessages.logicalKey, replyKey(eventId)), eq(whatsappOutboundMessages.conversationId, conversationId),
          eq(whatsappOutboundMessages.messageType, 'INTERACTIVE'))).limit(1);
      return reply?.interactive?.buttons.some((button) => {
        const parsed = parseActionButton(button.id);
        return parsed?.verb === 'confirm' && parsed.actionId === actionId;
      }) ?? false;
    } catch (error) {
      throw new ProposalReplyCheckError('Não foi possível verificar a saída da proposta', { cause: error });
    }
  }

  private async plain(event: Event, body: string, key: string, linkId?: string) {
    await this.outbound.enqueueText({ connectionId: event.connectionId, recipientId: event.senderId, linkId: linkId ?? null, logicalKey: `${key}:${event.id}`, body });
    this.replied.add(event.id);
  }

  /** Enfileira a resposta e os documentos e registra a fala do Nero na mesma transação. */
  private async say(event: Event, link: Link, conversation: Conversation, body: string, key: string,
    options: { buttons?: OutboundButton[]; memory?: string; itemRefusal?: boolean; refusalEvents?: string[]; documents?: OutgoingDocument[]; finishEvents?: string[]; closeTopic?: boolean } = {}) {
    await this.database.db.transaction(async (tx) => {
      const input = {
        connectionId: event.connectionId, recipientId: event.senderId, linkId: link.id, conversationId: conversation.id,
        companyId: conversation.status === 'ACTIVE' ? conversation.companyId : null, companyLinkId: conversation.status === 'ACTIVE' ? conversation.companyLinkId : null,
        logicalKey: key, body,
      };
      const asDocument = ({ mediaId, fileName }: OutgoingDocument) => ({ mediaId, fileName });
      const { captioned, separate } = splitReply(body, options.documents ?? [], Boolean(options.buttons));
      const outboundMessageId = options.buttons
        ? await this.outbound.enqueueInteractive({ ...input, buttons: options.buttons }, tx)
        : captioned
          ? await this.outbound.enqueueDocument({ ...input, document: asDocument(captioned) }, tx)
          : await this.outbound.enqueueText(input, tx);
      if (outboundMessageId) {
        let predecessorLogicalKey = key;
        for (const [index, item] of separate.entries()) {
          const logicalKey = `nero-doc:${event.id}:${index + 1}`;
          await this.outbound.enqueueDocument({ ...input, logicalKey, body: item.title, document: asDocument(item), predecessorLogicalKey }, tx);
          predecessorLogicalKey = logicalKey;
        }
        await this.conversations.append(conversation.id, [{ role: 'ASSISTANT', content: options.memory ?? body, source: 'SYSTEM', outboundMessageId }], tx);
      }
      if (options.refusalEvents?.length) {
        const [persisted] = outboundMessageId ? [{ id: outboundMessageId }] : await tx.select({ id: whatsappOutboundMessages.id })
          .from(whatsappOutboundMessages).where(eq(whatsappOutboundMessages.logicalKey, key)).limit(1);
        if (!persisted) throw new Error('Recusa de mídia sem saída persistida');
        // Os itens suprimidos pelo mesmo motivo ficam ligados à mesma recusa no mesmo commit.
        await this.conversations.append(conversation.id, options.refusalEvents.map((inboxEventId) => ({
          role: 'TOOL', source: 'SYSTEM', content: `Arquivo não foi guardado: ${body}`, inboxEventId, outboundMessageId: persisted.id,
        })), tx);
      }
      const now = new Date();
      await this.conversations.touch(conversation.id, now, tx);
      if (options.closeTopic) await this.conversations.close(conversation.id, 'NEW_TOPIC', now, tx);
      // A rajada inteira precisa sair da inbox junto com a resposta, inclusive se outro evento chegar antes do retry.
      if (options.finishEvents) await this.finish(options.finishEvents, undefined, tx);
    });
    // A recusa responde só ao item. A rajada ainda pode precisar de resposta.
    if (!options.itemRefusal) this.replied.add(event.id);
  }

  private async activeLink(event: Event): Promise<Link | null> {
    const [link] = await this.database.db.select({ id: whatsappLinks.id, userId: whatsappLinks.userId, mode: whatsappSessions.mode })
      .from(whatsappLinks).innerJoin(whatsappSessions, eq(whatsappSessions.linkId, whatsappLinks.id)).innerJoin(users, eq(users.id, whatsappLinks.userId))
      .where(and(eq(whatsappLinks.connectionId, event.connectionId), eq(whatsappLinks.senderId, event.senderId), eq(whatsappLinks.status, 'ACTIVE'), eq(users.status, 'ACTIVE'))).limit(1);
    return link ?? null;
  }

  /** Mensagens ainda não processadas do mesmo remetente formam um único turno (rajada). */
  private async collectBurst(event: Event) {
    const rows = await this.database.db.select().from(whatsappInboxEvents)
      .where(and(
        eq(whatsappInboxEvents.connectionId, event.connectionId), eq(whatsappInboxEvents.senderId, event.senderId),
        inArray(whatsappInboxEvents.messageType, ['text', 'audio', 'image', 'document']), isNull(whatsappInboxEvents.processedAt),
        isNull(whatsappInboxEvents.redactedAt), or(eq(whatsappInboxEvents.id, event.id), lte(whatsappInboxEvents.receivedAt, new Date())),
      ))
      .orderBy(asc(whatsappInboxEvents.receivedAt), asc(whatsappInboxEvents.id));
    return rows.filter((row) => row.id === event.id || row.messageType === 'audio' || isMediaEvent(row)
      || (row.messageText?.trim() && !connectionToken(row.messageText) && !OPT_OUT.test(row.messageText.trim())));
  }

  /** Transcreve os áudios do lote. Recusas recebem resposta própria e saem do turno; os textos seguem. */
  private async transcribeBatch(batch: Event[], link: Link, conversation: Conversation) {
    const ready: Event[] = [];
    for (const item of batch) {
      if (isMediaEvent(item)) { if (this.orchestrator.enabled()) ready.push(item); continue; }
      if (item.messageType !== 'audio') { ready.push(item); continue; }
      if (!this.orchestrator.enabled()) continue;
      // Retentativa de um áudio que já foi recusado (ou ficou vazio): ele já recebeu resposta, só sai do turno.
      if (item.transcriptionStatus && item.transcriptionStatus !== 'DONE') continue;
      const outcome = await this.audio.transcribe(item);
      if (outcome.ok) ready.push({ ...item, messageText: outcome.text });
      else if (outcome.reason !== 'REDACTED') await this.say(item, link, conversation, AUDIO_REPLIES[outcome.reason], `nero-audio:${item.id}`, { itemRefusal: true });
    }
    return ready;
  }

  private async processLockedEvent(eventId: string) {
    const [event] = await this.database.db.select().from(whatsappInboxEvents).where(eq(whatsappInboxEvents.id, eventId)).limit(1);
    if (!event || event.processedAt) return;
    if (event.redactedAt) return this.finish([event.id]);
    if (await this.hasPrimaryReply(event.id)) return this.finish([event.id]);
    let batchIds = [event.id];
    try {
      const isAudio = event.messageType === 'audio';
      // Áudio e legenda não viram token de vínculo, desconexão ou confirmação de vínculo.
      const text = isAudio || isMediaEvent(event) ? '' : event.messageText?.trim() ?? '';
      const token = text ? connectionToken(text) : null;
      const optOut = OPT_OUT.test(text);
      const linkAck = LINK_ACK.test(text);
      const controlBatch = token || optOut || linkAck ? await this.collectBurst(event) : null;
      const canUseControl = !controlBatch?.some(isMediaEvent);
      // Um remetente conhecido pode provar outra empresa; token de QR nunca vai para a IA.
      if (token && canUseControl) {
        const challenge = await this.links.captureCandidate(event.connectionId, event.senderId, event.senderId, text);
        if (challenge) { await this.plain(event, challenge.message, 'link'); await this.finish(batchIds); return; }
      }
      const link = await this.activeLink(event);
      if (!link) {
        // Número novo que acabou de ler o QR: a orientação certa é confirmar na web, não "vincular".
        const waitingWeb = linkAck && canUseControl && !buttonReplyId(event.payload) && await this.links.hasPendingCandidate(event.connectionId, event.senderId);
        if (text) await this.plain(event, waitingWeb ? TEXT.pendingLink : TEXT.unlinked, waitingWeb ? 'link-pending' : 'link');
        await this.finish(batchIds); return;
      }
      if (link.mode === 'PAUSED') { await this.finish(batchIds); return; }
      if (optOut && canUseControl) {
        await this.links.disconnectNumber(link.id, link.userId);
        await this.plain(event, TEXT.optOut, 'opt-out'); await this.finish(batchIds); return;
      }
      const buttonId = buttonReplyId(event.payload);
      if (linkAck && canUseControl && !buttonId && await this.links.hasPendingCandidate(event.connectionId, event.senderId)) {
        await this.plain(event, TEXT.pendingLink, 'link-pending', link.id); await this.finish(batchIds); return;
      }
      if (!buttonId && !isAudio && !isMediaEvent(event) && (event.messageType !== 'text' || !text)) { await this.plain(event, TEXT.unsupported, 'unsupported', link.id); await this.finish(batchIds); return; }
      const eligible: CompanyOption[] = await this.links.eligibleCompanies(link.id, link.userId);
      if (!eligible.length) {
        const linked = await this.links.hasLinkedCompanies(link.id, link.userId);
        await this.plain(event, linked ? TEXT.noNeroAccess : TEXT.noCompany, linked ? 'no-nero-access' : 'no-company', link.id);
        await this.finish(batchIds); return;
      }
      // resumeOrOpen também seleciona automaticamente quando só resta uma empresa elegível.
      // Essa transição precisa tratar a mídia pendente como a seleção explícita.
      const [awaiting] = eligible.length === 1 ? await this.database.db.select({ id: neroConversations.id }).from(neroConversations)
        .where(and(eq(neroConversations.linkId, link.id), eq(neroConversations.status, 'AWAITING_COMPANY'))).limit(1) : [];
      const selectionBatch = awaiting && !buttonId ? controlBatch ?? await this.collectBurst(event) : null;
      const selection = awaiting && (buttonId || selectionBatch?.length === 1)
        ? resolveCompany(eligible, { text: buttonId ? null : event.messageText, buttonId }) : null;
      const deferAudioSelection = Boolean(awaiting && selectionBatch?.length === 1 && event.messageType === 'audio');
      // Se esta entrada é a própria escolha, seu marcador acompanha o UPDATE de autoativação.
      let conversation = await this.conversations.resumeOrOpen(link, eligible, new Date(), { eventId: selection ? event.id : undefined, defer: deferAudioSelection });
      let automaticallySelected = awaiting?.id === conversation.id && conversation.status === 'ACTIVE';
      if (buttonId) {
        if (automaticallySelected && resolveCompany(eligible, { text: null, buttonId })) {
          await this.respondAfterSelection(event, link, conversation, eligible, batchIds);
        } else await this.handleButton(event, link, conversation, eligible, buttonId);
      }
      else {
        const batch = selectionBatch ?? controlBatch ?? await this.collectBurst(event);
        batchIds = [...new Set([event.id, ...eventIds(batch)])];
        const ready = await this.transcribeBatch(token ? batch.filter((item) => item.id !== event.id) : batch, link, conversation);
        if (deferAudioSelection && conversation.status === 'AWAITING_COMPANY') {
          const spokenChoice = ready.length === 1 ? resolveCompany(eligible, { text: ready[0].messageText, buttonId: null }) : null;
          const active = await this.conversations.selectCompany(conversation.id, eligible[0], spokenChoice ? ready[0].id : undefined);
          if (active) { conversation = active; automaticallySelected = true; }
        }
        if (ready.length) {
          const choice = automaticallySelected && ready.length === 1 && !isMediaEvent(ready[0])
            ? resolveCompany(eligible, { text: ready[0].messageText, buttonId: null }) : null;
          if (choice) await this.respondAfterSelection(ready[0], link, conversation, eligible, batchIds);
          else {
            if (automaticallySelected) await this.storeMedia(link, conversation);
            await this.handleTurn(ready, link, conversation, eligible, batchIds);
          }
        }
        else if (batch.length && !this.orchestrator.enabled()) await this.say(event, link, conversation, TEXT.disabled, replyKey(event.id), { finishEvents: batchIds });
      }
      await this.database.db.update(whatsappSessions).set({ lastInboundAt: event.receivedAt, updatedAt: new Date() }).where(eq(whatsappSessions.linkId, link.id));
      await this.finish(batchIds);
    } catch (error) {
      // Sem confirmação da saída, deixe o job tentar de novo e mantenha os botões disponíveis.
      if (error instanceof ProposalReplyCheckError) throw error;
      // O commit pode ter gravado a resposta sem que o worker tenha recebido a confirmação.
      if ((await this.settledInboxEvent(event.id)).processedAt) return;
      const message = error instanceof Error ? error.message : 'Erro desconhecido';
      await this.database.db.update(assistantRuns).set({
        status: 'FAILED',
        errorMessage: sql`CASE WHEN ${assistantRuns.redactedAt} IS NULL THEN ${message} END`,
        finishedAt: new Date(),
      }).where(inArray(assistantRuns.inboxEventId, batchIds));
      // Se o usuário já recebeu uma resposta neste evento, só registramos o erro.
      if (!batchIds.some((id) => this.replied.has(id))) await this.plain(event, TEXT.failure, 'nilo-error');
      await this.finish(batchIds, message);
    } finally {
      for (const id of batchIds) this.replied.delete(id);
    }
  }

  private async currentTurnEvents(ids: string[], tx?: Tx, lock: 'share' | 'update' = 'share') {
    const cutoff = new Date(Date.now() - NERO_RETENTION_DAYS * 86_400_000);
    const query = (tx ?? this.database.db).select().from(whatsappInboxEvents)
      .where(and(
        inArray(whatsappInboxEvents.id, ids),
        isNull(whatsappInboxEvents.redactedAt), gte(whatsappInboxEvents.receivedAt, cutoff),
      )).orderBy(asc(whatsappInboxEvents.receivedAt), asc(whatsappInboxEvents.id));
    return tx ? query.for(lock) : query;
  }

  private async currentTextEvents(batch: Event[], tx?: Tx) {
    return (await this.currentTurnEvents(eventIds(batch), tx)).flatMap((row) => {
      const messageText = row.messageText?.trim();
      return messageText ? [{ ...row, messageText }] : [];
    });
  }

  /** Mantém as origens disponíveis até gravar o histórico, sem segurar locks durante o turno do modelo. */
  private async appendTurn(conversationId: string, batch: Event[]) {
    return this.database.db.transaction(async (tx) => {
      const current = await this.currentTextEvents(batch, tx);
      const last = current.at(-1);
      if (!last) return null;
      await this.conversations.append(conversationId, current.map((item) => ({
        role: 'USER', content: item.messageText, source: item.messageType === 'audio' ? 'AUDIO' : 'TEXT', inboxEventId: item.id,
      })), tx);
      return last;
    });
  }

  private async handleTurn(batch: Event[], link: Link, conversation: Conversation, eligible: CompanyOption[], batchIds: string[]) {
    // A rajada originalmente mista não aciona comandos, mesmo se a mídia for removida pela retenção.
    if (batch.some(isMediaEvent)) return this.handleMediaTurn(batch, link, conversation, eligible, batchIds);
    const current = await this.currentTextEvents(batch);
    const last = current.at(-1);
    if (!last) return;
    const texts = current.map((item) => item.messageText);

    if (conversation.status === 'ACTIVE' && current.length === 1
      && await this.conversations.selectedByEvent(conversation.id, last.id)) {
      return this.respondAfterSelection(last, link, conversation, eligible, batchIds);
    }

    if (conversation.status === 'AWAITING_COMPANY') {
      // Só interpreta "1"/nome como escolha se já houver um pedido guardado nesta conversa.
      const hasRequest = (await this.conversations.history(conversation.id)).some((item) => item.role === 'USER');
      const choice = hasRequest && texts.length === 1 ? resolveCompany(eligible, { text: texts[0], buttonId: null }) : null;
      if (choice) {
        const active = await this.conversations.selectCompany(conversation.id, choice, last.id);
        if (active) return this.respondAfterSelection(last, link, active, eligible, batchIds);
      }
      const saved = await this.appendTurn(conversation.id, current);
      if (saved) return this.askCompany(saved, link, conversation, eligible, batchIds);
      return;
    }

    const pending = await this.actions.pending(conversation.id);
    // "sim"/"cancelar" digitados só valem quando a última fala do Nero é a própria proposta pendente.
    const answersProposal = pending ? await this.lastSpeechIs(conversation.id, pending.summaryText) : false;
    if (texts.length === 1 && CONFIRM_TEXT.test(texts[0])) {
      if (pending && answersProposal) return this.confirmAction(last, link, conversation, eligible, pending.id, batchIds);
      if (!pending) {
        // Proposta que venceu: "sim" digitado logo depois dela recebe o aviso de expiração, não vai ao modelo.
        const latest = await this.actions.latest(conversation.id);
        if (latest?.status === 'EXPIRED' && await this.lastSpeechIs(conversation.id, latest.summaryText)) return this.say(last, link, conversation, TEXT.expired, `nero:${last.id}`);
        if (/^(?:confirmo|confirma|confirmar)[.!]*$/i.test(texts[0])) return this.say(last, link, conversation, TEXT.noPending, `nero:${last.id}`);
      }
    }
    if (pending && answersProposal && texts.length === 1 && CANCEL_TEXT.test(texts[0])) return this.cancelAction(last, link, conversation, pending.id);
    const saved = await this.appendTurn(conversation.id, current);
    if (saved) return this.respond(saved, link, conversation, eligible, batchIds);
  }

  /** Registra mídia e falas da rajada juntas, revalidando as origens antes de gravar. */
  private async handleMediaTurn(batch: Event[], link: Link, conversation: Conversation, eligible: CompanyOption[], batchIds: string[]) {
    const { current, registered } = await this.database.db.transaction(async (tx) => {
      const current = await this.currentTurnEvents(eventIds(batch), tx, 'update');
      const registered = new Map((await this.media.register(tx, conversation.id, current.filter(isMediaEvent)))
        .map((outcome) => [outcome.eventId, outcome]));
      await this.conversations.append(conversation.id, current.flatMap((item): NewMessage[] => {
        if (isMediaEvent(item)) return registered.get(item.id)?.messages ?? [];
        return item.messageText?.trim()
          ? [{ role: 'USER', source: item.messageType === 'audio' ? 'AUDIO' : 'TEXT', content: item.messageText, inboxEventId: item.id }]
          : [];
      }), tx);
      return { current, registered };
    });

    await this.refuseMedia(link, conversation, [...registered.values()]);
    const fresh = await this.currentTurnEvents(eventIds(current));
    const last = fresh.at(-1);
    if (!last) return;
    const hasText = (events: Event[]) => events.some((item) => isMediaEvent(item)
      ? registered.get(item.id)?.hasCaption
      : Boolean(item.messageText?.trim()));
    if (conversation.status === 'AWAITING_COMPANY') {
      if (hasText(fresh) || fresh.some((item) => registered.get(item.id)?.refusal === null)) {
        await this.askCompany(last, link, conversation, eligible, batchIds);
      }
      return;
    }

    await this.storeMedia(link, conversation);
    // O download pode demorar. Não use uma origem que venceu ou foi redigida nesse intervalo.
    const afterStore = await this.currentTurnEvents(eventIds(fresh));
    const anchor = afterStore.at(-1);
    if (anchor && (hasText(afterStore) || await this.hasStoredMedia(link, conversation, eventIds(afterStore.filter(isMediaEvent))))) {
      await this.respond(anchor, link, conversation, eligible, batchIds);
    }
  }

  private async storeMedia(link: Link, conversation: Conversation) {
    if (conversation.status !== 'ACTIVE' || !conversation.companyId || !this.orchestrator.enabled()) return;
    const outcomes = await this.media.storePending(conversation.id, { companyId: conversation.companyId, userId: link.userId });
    await this.conversations.append(conversation.id, outcomes.filter((outcome) => outcome.refusal === null).map((outcome) => ({
      role: 'TOOL', content: outcome.memory, source: 'SYSTEM', inboxEventId: outcome.eventId,
    })));
    await this.refuseMedia(link, conversation, outcomes);
  }

  private async hasStoredMedia(link: Link, conversation: Conversation, ids?: string[]) {
    if (conversation.status !== 'ACTIVE' || !conversation.companyId) return false;
    return this.media.hasStored(conversation.id, { companyId: conversation.companyId, userId: link.userId }, ids);
  }

  /** Uma recusa de cada motivo por turno. Origens redigidas ou vencidas não geram nova saída. */
  private async refuseMedia(link: Link, conversation: Conversation, outcomes: MediaRefusal[]) {
    const reasons = new Map(outcomes.flatMap((outcome) => outcome.refusal ? [[outcome.eventId, outcome]] : []));
    if (!reasons.size) return;
    const events = await this.currentTurnEvents([...reasons.keys()]);
    const covered = await this.database.db.select({ eventId: neroMessages.inboxEventId }).from(neroMessages)
      .innerJoin(whatsappOutboundMessages, eq(whatsappOutboundMessages.id, neroMessages.outboundMessageId))
      .where(and(eq(neroMessages.conversationId, conversation.id), inArray(neroMessages.inboxEventId, events.map((event) => event.id)),
        like(whatsappOutboundMessages.logicalKey, 'nero-media:%')));
    const acknowledged = new Set(covered.map((entry) => entry.eventId));
    const sent = new Set<MediaRejection>();
    for (const event of events) {
      const outcome = reasons.get(event.id);
      const reason = outcome?.refusal;
      if (!reason || sent.has(reason) || acknowledged.has(event.id)) continue;
      const sameReason = events.filter((item) => !acknowledged.has(item.id) && reasons.get(item.id)?.refusal === reason).map((item) => item.id);
      await this.say(event, link, conversation, outcome.reply ?? MEDIA_REPLIES[reason], `nero-media:${event.id}`, { itemRefusal: true, refusalEvents: sameReason });
      sent.add(reason);
    }
  }

  private async handleButton(event: Event, link: Link, conversation: Conversation, eligible: CompanyOption[], buttonId: string) {
    if (buttonId.startsWith(COMPANY_BUTTON_PREFIX)) {
      const choice = resolveCompany(eligible, { text: null, buttonId });
      if (choice && conversation.status === 'ACTIVE' && choice.companyLinkId === conversation.companyLinkId
        && await this.conversations.selectedByEvent(conversation.id, event.id)) {
        return this.respondAfterSelection(event, link, conversation, eligible, [event.id]);
      }
      const active = choice && conversation.status === 'AWAITING_COMPANY'
        ? await this.conversations.selectCompany(conversation.id, choice, event.id) : null;
      if (active) return this.respondAfterSelection(event, link, active, eligible, [event.id]);
      return this.say(event, link, conversation, 'Essa escolha não está mais disponível. Me diga de novo o que precisa.', `nero:${event.id}`);
    }
    const parsed = parseActionButton(buttonId);
    if (!parsed || conversation.status !== 'ACTIVE') return this.say(event, link, conversation, TEXT.stale, `nero:${event.id}`);
    if (parsed.verb === 'confirm') return this.confirmAction(event, link, conversation, eligible, parsed.actionId, [event.id]);
    if (parsed.verb === 'cancel') return this.cancelAction(event, link, conversation, parsed.actionId);
    // Corrigir só vale para a proposta que ainda está pendente; ela é substituída antes de o modelo preparar outra.
    const pending = await this.actions.pending(conversation.id);
    if (pending?.id !== parsed.actionId) return this.say(event, link, conversation, TEXT.stale, `nero:${event.id}`);
    await this.actions.supersede(parsed.actionId, conversation.id, link.userId);
    await this.conversations.append(conversation.id, [{ role: 'USER', content: 'Quero corrigir a proposta.', source: 'BUTTON', inboxEventId: event.id }]);
    return this.respond(event, link, conversation, eligible, [event.id], 'O usuário tocou em Corrigir. Pergunte o que ele quer mudar e depois prepare uma nova proposta completa.');
  }

  /** A última fala do Nero (ignorando registros de ferramenta) é exatamente `text`? */
  private async lastSpeechIs(conversationId: string, text: string | null) {
    if (!text) return false;
    const last = (await this.conversations.history(conversationId)).filter((item) => item.role !== 'TOOL').at(-1);
    return last?.role === 'ASSISTANT' && last.content === text.trim();
  }

  /** Escolha de empresa feita em conversa aberta por troca de empresa: o pedido veio da conversa anterior. */
  private async respondAfterSelection(event: Event, link: Link, conversation: Conversation, eligible: CompanyOption[], batchIds: string[]) {
    const pending = await this.database.db.select({ source: neroMessages.source, inboxEventId: neroMessages.inboxEventId })
      .from(neroMessages).where(and(eq(neroMessages.conversationId, conversation.id), eq(neroMessages.role, 'USER')));
    const name = eligible.find((item) => item.companyLinkId === conversation.companyLinkId)?.tradeName ?? '';
    await this.storeMedia(link, conversation);
    if (!pending.length) return this.say(event, link, conversation, `Certo, ${bold(name)}. Como posso ajudar?`, replyKey(event.id), { finishEvents: batchIds });
    const text = pending.filter((item) => item.source === 'TEXT' || item.source === 'AUDIO');
    const hasText = text.some((item) => item.inboxEventId === null)
      || (await this.currentTurnEvents(text.flatMap((item) => item.inboxEventId ? [item.inboxEventId] : []))).length > 0;
    if (!hasText && !await this.hasStoredMedia(link, conversation)) return;
    if (await this.conversations.openedByCompanySwitch(conversation)) {
      return this.respond(event, link, conversation, eligible, batchIds, `A empresa desta conversa já foi trocada para ${name}. Atenda o pedido do usuário nesta empresa, sem chamar trocar_empresa de novo.`);
    }
    return this.respond(event, link, conversation, eligible, batchIds);
  }

  private async askCompany(event: Event, link: Link, conversation: Conversation, eligible: CompanyOption[], batchIds?: string[]) {
    const question = companyQuestion(eligible);
    return this.say(event, link, conversation, question.body, `nero-company:${event.id}`, { buttons: question.buttons, finishEvents: batchIds });
  }

  /** Modelo e versão do prompt, para rastrear o comportamento; a coluna aceita 80 caracteres. */
  private runModel() {
    const version = `@${NERO_PROMPT_VERSION}`;
    return `${this.orchestrator.modelName.slice(0, 80 - version.length)}${version}`;
  }

  private async startRun(event: Event, link: Link, company: CompanyOption) {
    const [created] = await this.database.db.insert(assistantRuns).values({
      inboxEventId: event.id, linkId: link.id, companyId: company.companyId, companyLinkId: company.companyLinkId, userId: link.userId, model: this.runModel(),
    }).onConflictDoUpdate({ target: assistantRuns.inboxEventId, set: { companyId: company.companyId, companyLinkId: company.companyLinkId, status: 'RUNNING' } }).returning({ id: assistantRuns.id });
    return created.id;
  }

  private async contextFor(event: Event, link: Link, conversation: Conversation, eligible: CompanyOption[]): Promise<{ ctx: ExecutionContext; company: CompanyOption } | null> {
    const company = eligible.find((item) => item.companyLinkId === conversation.companyLinkId && item.companyId === conversation.companyId);
    if (!company) return null;
    const runId = await this.startRun(event, link, company);
    const ctx = await loadExecutionContext(this.database.db, {
      channel: 'WHATSAPP', userId: link.userId, companyId: company.companyId, companyLinkId: company.companyLinkId, companyName: company.tradeName,
      companyCount: eligible.length, linkId: link.id, conversationId: conversation.id, runId,
    });
    return ctx ? { ctx, company } : null;
  }

  private async respond(event: Event, link: Link, conversation: Conversation, eligible: CompanyOption[], batchIds: string[], developerNote?: string, rerun = false): Promise<void> {
    const key = replyKey(event.id);
    if (await this.hasPrimaryReply(event.id)) return this.finish(batchIds);
    if (!this.orchestrator.enabled()) return this.say(event, link, conversation, TEXT.disabled, key, { finishEvents: batchIds });
    // A seleção é durável antes do I/O: uma retomada já ACTIVE também precisa drenar PENDING antes do modelo.
    await this.storeMedia(link, conversation);
    const resolved = await this.contextFor(event, link, conversation, eligible);
    if (!resolved) { await this.conversations.close(conversation.id, 'LINK_REVOKED'); return this.plain(event, TEXT.revoked, 'nero-revoked', link.id); }
    const { ctx, company } = resolved;
    const pending = await this.actions.pending(conversation.id);
    const result = await this.orchestrator.run(ctx, { history: await this.conversations.history(conversation.id), pendingSummary: pending?.summaryText ?? null, developerNote });
    await this.conversations.append(conversation.id, result.memories.map((memory) => ({ role: 'TOOL' as const, content: memory, source: 'SYSTEM' as const })));
    await this.database.db.update(assistantRuns).set({ status: 'COMPLETED', toolCallCount: sql`coalesce(${assistantRuns.toolCallCount}, 0) + ${result.toolCallCount}`, inputTokens: sql`coalesce(${assistantRuns.inputTokens}, 0) + ${result.inputTokens}`, outputTokens: sql`coalesce(${assistantRuns.outputTokens}, 0) + ${result.outputTokens}`, finishedAt: new Date() }).where(eq(assistantRuns.id, ctx.runId));

    if (result.outcome.kind === 'SWITCH_COMPANY') {
      if (result.documents.length) {
        await this.conversations.append(conversation.id, [{ role: 'TOOL', content: 'PDF não enviado por troca de empresa', source: 'SYSTEM' }]);
      }
      const named = result.outcome.companyName;
      if (named && findCompanyByName([company], named)) return this.say(event, link, conversation, `Já estamos na ${bold(company.tradeName)}.`, key, { finishEvents: batchIds });
      // Rerun: a troca já foi feita; outro pedido de troca não troca de novo (evita ida e volta entre empresas).
      if (rerun) return this.say(event, link, conversation, `Estamos na ${bold(company.tradeName)}. Se quiser falar de outra empresa, me diga qual.`, key, { finishEvents: batchIds });
      const others = eligible.filter((item) => item.companyLinkId !== company.companyLinkId);
      // A escolha automática entre duas empresas só vale quando o usuário não citou nenhuma.
      const target = findCompanyByName(others, named) ?? (named === null && eligible.length === 2 ? others[0] ?? null : null);
      const carried = await this.conversations.trailingUserMessages(conversation.id);
      await this.conversations.close(conversation.id, 'COMPANY_SWITCH');
      const next = await this.conversations.open(link, target);
      await this.conversations.append(next.id, carried.map((item) => ({ role: 'USER' as const, content: item.content, source: item.source as NewMessage['source'], inboxEventId: item.inboxEventId })));
      if (!target) return this.askCompany(event, link, next, eligible, batchIds);
      return this.respond(event, link, next, eligible, batchIds, `A empresa desta conversa já foi trocada para ${target.tradeName}. Atenda o pedido do usuário nesta empresa, sem chamar trocar_empresa de novo.`, true);
    }
    if (result.outcome.kind === 'PROPOSAL') {
      try {
        await this.say(event, link, conversation, result.outcome.summary, key, {
          buttons: actionButtons(result.outcome.actionId), documents: result.documents, finishEvents: batchIds,
        });
      } catch (error) {
        if (await this.hasProposalReply(event.id, conversation.id, result.outcome.actionId)) {
          this.replied.add(event.id);
          return;
        }
        // A proposta sem mensagem de confirmação deixa de ficar pendente.
        await this.actions.supersede(result.outcome.actionId, conversation.id, link.userId);
        throw error;
      }
    } else {
      await this.say(event, link, conversation, withCompanyHeader(result.outcome.text, company.tradeName, eligible.length), key, {
        memory: result.outcome.text, documents: result.documents, finishEvents: batchIds, closeTopic: result.closeAfterTurn,
      });
    }
  }

  private async confirmAction(event: Event, link: Link, conversation: Conversation, eligible: CompanyOption[], actionId: string, batchIds: string[]) {
    const resolved = await this.contextFor(event, link, conversation, eligible);
    if (!resolved) { await this.conversations.close(conversation.id, 'LINK_REVOKED'); return this.plain(event, TEXT.revoked, 'nero-revoked', link.id); }
    const result = await this.actions.confirm(actionId, resolved.ctx);
    await this.database.db.update(assistantRuns).set({ status: 'COMPLETED', finishedAt: new Date() }).where(eq(assistantRuns.id, resolved.ctx.runId));
    const key = `nero-action:${actionId}:${event.id}`;
    if (result.status === 'EXECUTED') {
      await this.conversations.append(conversation.id, [{ role: 'TOOL', content: `Proposta confirmada e gravada: ${result.labels.join('; ')}.`, source: 'SYSTEM' }]);
      return this.say(event, link, conversation, [`✅ Pronto! Gravei na ${bold(resolved.company.tradeName)}:`, ...result.labels.map((label) => `• ${label}`)].join('\n'), key);
    }
    if (result.status === 'ALREADY_EXECUTED') return this.say(event, link, conversation, TEXT.already, key);
    if ('current' in result) return this.say(event, link, conversation, result.current === 'EXPIRED' ? TEXT.expired : TEXT.stale, key);
    if (!('cause' in result)) return;
    if (result.status === 'RETRYABLE') return this.say(event, link, conversation, TEXT.retry, key);
    const cause = describeCause(result.cause);
    await this.conversations.append(conversation.id, [{ role: 'TOOL', content: `A gravação confirmada falhou e nada foi salvo. Motivo: ${cause}`, source: 'SYSTEM' }]);
    if (!this.orchestrator.enabled()) return this.say(event, link, conversation, `⚠️ Nada foi gravado. ${result.cause.message}`, key);
    return this.respond(event, link, conversation, eligible, batchIds, `A gravação confirmada falhou e nada foi salvo. Motivo: ${cause}. Comece a resposta com "⚠️ Nada foi gravado." Explique o motivo em palavras simples e sugira uma correção concreta.`);
  }

  private async cancelAction(event: Event, link: Link, conversation: Conversation, actionId: string) {
    const canceled = await this.actions.reject(actionId, conversation.id, link.userId);
    if (canceled) await this.conversations.append(conversation.id, [{ role: 'TOOL', content: 'Usuário cancelou a proposta. Nada foi gravado.', source: 'SYSTEM' }]);
    return this.say(event, link, conversation, canceled ? TEXT.canceled : TEXT.stale, `nero-action:${actionId}:${event.id}`);
  }
}
