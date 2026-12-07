import { Inject, Injectable, Logger } from '@nestjs/common';
import { assistantActions, assistantRuns, integrationOutbox, neroConversations, neroMessages, users, whatsappInboxEvents, whatsappLinks, whatsappOutboundMessages, whatsappSessions } from '@gestaonf/database/schema';
import { and, asc, eq, gte, inArray, isNotNull, isNull, like, lte, or, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.module.js';
import { connectionToken, WhatsAppLinkService } from '../whatsapp/whatsapp-link.service.js';
import { WhatsAppOutboundService, type OutboundDocument } from '../whatsapp/whatsapp-outbound.service.js';
import { WhatsAppConnectionService, PROVIDER_DEACTIVATED } from '../whatsapp/whatsapp-connection.service.js';
import { isInboundExpired, inboundOriginAt, isResolvedInboxEvent, isWahaEvent, type ResolvedInboxEvent } from '../whatsapp/inbox-event.js';
import type { OutboundButton } from '../whatsapp/meta-cloud.client.js';
import { ActionService } from './actions/action.service.js';
import { actionButtons, parseActionButton } from './actions/action-summary.js';
import { describeCause } from './actions/error-translator.js';
import { hashWahaReference, isBareWahaControl, newWahaActionReference, storedQuote, storedWahaCommand, typedDecision, wahaCommandLines, WAHA_CODE_FALLBACK_INTRO, WAHA_POLL_VOTE_TYPE, WAHA_PROPOSAL_POLL, type StoredWahaCommand, type WahaVerb } from './actions/waha-action-command.js';
import { AgentOrchestrator } from './agent-orchestrator.service.js';
import { AUDIO_REPLIES, AudioTranscriptionService } from './audio/audio-transcription.service.js';
import { COMPANY_BUTTON_PREFIX, companyQuestion, findCompanyByName, resolveCompany, resolveWahaCompany, STALE_COMPANY_CHOICE, type CompanyListSnapshot, type CompanyOption, type WahaCompanyChoice } from './company-selection.js';
import { ConversationService, type Conversation, type NewMessage } from './conversation.service.js';
import type { Tx } from './db-types.js';
import { splitReply } from './documents/document-delivery.js';
import { loadExecutionContext, type ExecutionContext } from './execution-context.js';
import { isMediaEvent, MEDIA_REPLIES, ReceivedMediaService, type MediaRejection } from './media/received-media.service.js';
import { bold, buttonReplyId, withCompanyHeader } from './nero-format.js';
import { NERO_RETENTION_DAYS } from './nero-retention.service.js';
import { NERO_PROMPT_VERSION } from './prompt.js';
import type { OutgoingDocument } from './tools/types.js';

type Event = ResolvedInboxEvent;
type Link = { id: string; userId: string; mode: string };
type MediaRefusal = { eventId: string; refusal: MediaRejection | null; reply?: string };

const OPT_OUT = /^(?:parar(?: todas as mensagens)?|desconectar(?: meu)? whatsapp)$/i;
const CONFIRM_TEXT = /^(?:sim|pode|confirmo|confirma|confirmar|pode (?:gravar|confirmar|lan[cç]ar|salvar))[.!]*$/i;
const CANCEL_TEXT = /^(?:cancela|cancelar|n[aã]o|deixa pra l[aá]|esquece)[.!]*$/i;
const LINK_ACK = /^(?:confirmado|confirmei|j[aá] confirmei|ok|pronto|feito)[.!]*$/i;
const replyKey = (eventId: string) => `nero:${eventId}`;
/** Chave lógica da enquete que acompanha o resumo gerado pela entrada `eventId`. */
const pollKey = (eventId: string) => `nero-poll:${eventId}`;
/** Enquetes por proposta: depois da terceira, o único recurso é o comando com código. */
const MAX_PROPOSAL_POLLS = 3;
const eventIds = (events: Event[]) => events.map((event) => event.id);

class ProposalReplyCheckError extends Error {}
/** A proposta deixou de estar pendente e válida antes de a resposta com a referência ser registrada. */
class ProposalUnavailableError extends Error {}
/** Colisões do índice único do hash: até cinco gerações de referência por proposta. */
const MAX_REFERENCE_GENERATIONS = 5;
const REFERENCE_HASH_INDEX = 'assistant_actions_confirmation_hash_uq';

function isReferenceCollision(error: unknown) {
  for (let current: unknown = error, depth = 0; current && typeof current === 'object' && depth < 4; depth += 1) {
    const { code, constraint_name: constraint, constraint: altConstraint, cause } = current as { code?: unknown; constraint_name?: unknown; constraint?: unknown; cause?: unknown };
    if (code === '23505' && (constraint === REFERENCE_HASH_INDEX || altConstraint === REFERENCE_HASH_INDEX)) return true;
    current = cause;
  }
  return false;
}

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
  // WAHA: a decisão é um voto na enquete ou uma resposta digitada do vocabulário fechado.
  retryWaha: 'Não consegui gravar agora e nada foi alterado. Tente confirmar de novo em instantes.',
  usePoll: 'Para decidir, toque numa opção da enquete abaixo.',
  voteFailed: 'Não consegui ler sua escolha na enquete. Toque de novo numa opção, por favor.',
  pollUnknown: 'Não reconheci essa enquete. Esta é a proposta que está valendo:',
  useSentCommand: 'Para decidir, envie o comando com o código que mandei acima.',
  staleCompany: 'Essa opção não está mais disponível.',
};

@Injectable()
export class NiloService {
  private readonly logger = new Logger(NiloService.name);
  /** Eventos que já receberam alguma resposta nesta execução: um erro posterior não deve mandar o aviso de falha por cima. */
  private readonly replied = new Set<string>();

  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(WhatsAppLinkService) private readonly links: WhatsAppLinkService,
    @Inject(WhatsAppOutboundService) private readonly outbound: WhatsAppOutboundService,
    @Inject(WhatsAppConnectionService) private readonly connections: WhatsAppConnectionService,
    @Inject(ConversationService) private readonly conversations: ConversationService,
    @Inject(ActionService) private readonly actions: ActionService,
    @Inject(AgentOrchestrator) private readonly orchestrator: AgentOrchestrator,
    @Inject(AudioTranscriptionService) private readonly audio: AudioTranscriptionService,
    @Inject(ReceivedMediaService) private readonly media: ReceivedMediaService,
  ) {}

  /** `jobActivationId` é a geração do payload do outbox. Quando informada, precisa coincidir com a da entrada. */
  async processInboxEvent(eventId: string, jobActivationId?: string | null) {
    const [event] = await this.database.db.select().from(whatsappInboxEvents).where(eq(whatsappInboxEvents.id, eventId)).limit(1);
    if (!event || event.processedAt) return;
    // Sem remetente comprovado a entrada não chega ao lock nem ao Nero.
    if (!isResolvedInboxEvent(event)) return;
    // Entrada WAHA velha (queda longa): termina sem resposta, antes do lock e do modelo.
    if (isInboundExpired(event)) return this.finish([event.id], 'INBOUND_EXPIRED');
    // Entrada de outra geração (ou de conexão desativada) não gera efeito, mesmo se o connectionId voltou a ser ativo.
    const generation = jobActivationId !== undefined && jobActivationId !== event.activationId ? 'STALE' : await this.connections.generation(event.connectionId, event.activationId);
    if (generation === 'STALE') return this.finish([event.id], PROVIDER_DEACTIVATED);
    if (generation === 'UNAVAILABLE') throw new Error('Canal do WhatsApp fora da seleção deste processo');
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
  private async hasProposalReply(event: Event, conversationId: string, actionId: string) {
    const eventId = event.id;
    try {
      await this.settledInboxEvent(eventId);
      if (isWahaEvent(event)) {
        // WAHA: a proposta é o resumo mais a enquete. Vale a enquete ligada à ação, à conversa e à outbox (mesma referência interna).
        const [row] = await this.database.db.select({ id: whatsappOutboundMessages.id }).from(whatsappOutboundMessages)
          .innerJoin(integrationOutbox, and(eq(integrationOutbox.aggregateId, whatsappOutboundMessages.id), eq(integrationOutbox.topic, 'whatsapp.outbound'),
            sql`${integrationOutbox.payload}->>'assistantActionId' = ${actionId}`))
          .where(and(eq(whatsappOutboundMessages.logicalKey, pollKey(eventId)), eq(whatsappOutboundMessages.conversationId, conversationId),
            eq(whatsappOutboundMessages.assistantActionId, actionId), eq(whatsappOutboundMessages.messageType, 'POLL'))).limit(1);
        return Boolean(row);
      }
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
    await this.outbound.enqueueText({ connectionId: event.connectionId, recipientId: event.senderId, chatId: event.chatId, originAt: inboundOriginAt(event), activationId: event.activationId, linkId: linkId ?? null, logicalKey: `${key}:${event.id}`, body });
    this.replied.add(event.id);
  }

  /** Enfileira a resposta e os documentos e registra a fala do Nero na mesma transação. */
  private async say(event: Event, link: Link, conversation: Conversation, body: string, key: string,
    options: { buttons?: OutboundButton[]; memory?: string; itemRefusal?: boolean; refusalEvents?: string[]; documents?: OutgoingDocument[]; finishEvents?: string[]; closeTopic?: boolean;
      /** WAHA: resumo seguido da enquete "Posso gravar?" da proposta, no mesmo commit; sem comando nem código no texto. */
      proposal?: { actionId: string };
      /** WAHA, último recurso: a proposta com os três comandos e o código (que só existe na mensagem; na ação fica o hash). */
      codeFallback?: { actionId: string; reference: string };
      /** WAHA: lista de empresas apresentada nesta saída, gravada na conversa no mesmo commit. */
      companySnapshot?: CompanyListSnapshot } = {}) {
    await this.database.db.transaction(async (tx) => {
      const input = {
        connectionId: event.connectionId, recipientId: event.senderId, chatId: event.chatId, originAt: inboundOriginAt(event), activationId: event.activationId, linkId: link.id, conversationId: conversation.id,
        companyId: conversation.status === 'ACTIVE' ? conversation.companyId : null, companyLinkId: conversation.status === 'ACTIVE' ? conversation.companyLinkId : null,
        logicalKey: key, body,
      };
      // A legenda não segue na referência: ela só vale para a saída, que ganha o corpo próprio.
      const asDocument = ({ title: _title, ...document }: OutgoingDocument): OutboundDocument => document;
      // A proposta WAHA é sempre uma mensagem de texto própria (os documentos seguem separados), como a Meta com botões.
      const { captioned, separate } = splitReply(body, options.documents ?? [], Boolean(options.buttons) || Boolean(options.proposal) || Boolean(options.codeFallback));
      // A proposta precisa seguir pendente e válida até o commit da saída que a apresenta (a confirmação trava a linha para atualizar).
      if (options.proposal && !await this.actions.holdPending(tx, options.proposal.actionId)) throw new ProposalUnavailableError('A proposta não está mais pendente');
      if (options.codeFallback) {
        // Hash e saída no mesmo commit; a colisão do índice único desfaz a transação inteira e sobe para uma nova geração.
        if (!await this.actions.bindReference(tx, options.codeFallback.actionId, hashWahaReference(options.codeFallback.reference))) throw new ProposalUnavailableError('A proposta não está mais pendente');
      }
      const outboundMessageId = options.buttons
        ? await this.outbound.enqueueInteractive({ ...input, buttons: options.buttons }, tx)
        : captioned
          ? await this.outbound.enqueueDocument({ ...input, document: asDocument(captioned) }, tx)
          : options.codeFallback
            ? await this.outbound.enqueueText({ ...input, body: `${body}\n\n${WAHA_CODE_FALLBACK_INTRO}\n${wahaCommandLines(options.codeFallback.reference)}`, assistantActionId: options.codeFallback.actionId }, tx)
            : options.proposal
              ? await this.outbound.enqueueText({ ...input, assistantActionId: options.proposal.actionId }, tx)
              : await this.outbound.enqueueText(input, tx);
      if (outboundMessageId && options.proposal) {
        await this.outbound.enqueuePoll({ ...input, logicalKey: pollKey(event.id), body: WAHA_PROPOSAL_POLL.name, assistantActionId: options.proposal.actionId, predecessorLogicalKey: key }, tx);
      }
      if (outboundMessageId && options.companySnapshot) await this.conversations.setCompanyOptions(conversation.id, options.companySnapshot, tx);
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
        eq(whatsappInboxEvents.connectionId, event.connectionId), eq(whatsappInboxEvents.senderId, event.senderId), eq(whatsappInboxEvents.senderResolution, 'RESOLVED'),
        event.activationId === null ? isNull(whatsappInboxEvents.activationId) : eq(whatsappInboxEvents.activationId, event.activationId),
        inArray(whatsappInboxEvents.messageType, ['text', 'audio', 'image', 'document']), isNull(whatsappInboxEvents.processedAt),
        isNull(whatsappInboxEvents.redactedAt), or(eq(whatsappInboxEvents.id, event.id), lte(whatsappInboxEvents.receivedAt, new Date())),
      ))
      .orderBy(asc(whatsappInboxEvents.receivedAt), asc(whatsappInboxEvents.id));
    const resolved = rows.filter(isResolvedInboxEvent);
    // Entrada pendente que já passou da janela (queda longa) não entra no turno de uma mensagem nova: termina sem resposta.
    const expired = resolved.filter((row) => row.id !== event.id && isInboundExpired(row));
    if (expired.length) await this.finish(expired.map((row) => row.id), 'INBOUND_EXPIRED');
    const expiredIds = new Set(expired.map((row) => row.id));
    return resolved.filter((row) => !expiredIds.has(row.id)).filter((row) => row.id === event.id || row.messageType === 'audio' || isMediaEvent(row)
      || (row.messageText?.trim() && !connectionToken(row.messageText) && !OPT_OUT.test(row.messageText.trim()) && !this.isWahaControl(row)));
  }

  /**
   * Decisão WAHA com turno próprio, que nunca entra no texto entregue ao modelo: voto na enquete, comando com código e verbo
   * com token extra. Uma palavra do vocabulário fechado (ex.: "sim") não é controle: segue para a rajada, o que garante que
   * ela só decide quando está sozinha nela.
   */
  private isWahaControl(event: Event) {
    if (!isWahaEvent(event) || isMediaEvent(event)) return false;
    if (event.messageType === WAHA_POLL_VOTE_TYPE) return true;
    return event.messageType === 'text' && (storedWahaCommand(event.payload) !== null
      || (isBareWahaControl(event.messageText) && typedDecision(event.messageText) === null));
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
    if (!event || event.processedAt || !isResolvedInboxEvent(event)) return;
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
      // WAHA: comando exato (gravado na entrada como verbo + hash) ou verbo de controle sem referência. Só texto direto.
      const wahaControl = this.isWahaControl(event);
      const command = wahaControl ? storedWahaCommand(event.payload) : null;
      const bareControl = wahaControl && !command;
      const controlBatch = token || optOut || linkAck ? await this.collectBurst(event) : null;
      const canUseControl = !controlBatch?.some(isMediaEvent);
      // Um remetente conhecido pode provar outra empresa; token de QR nunca vai para a IA.
      if (token && canUseControl) {
        // WAHA (com `chatId`): telefone canônico com `+` e chat declarado como prova do candidato. Meta mantém o formato atual.
        const challenge = await this.links.captureCandidate(event.connectionId, event.senderId, event.chatId ? `+${event.senderId}` : event.senderId, text, event.chatId);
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
      if (!buttonId && !isAudio && !isMediaEvent(event) && !wahaControl && (event.messageType !== 'text' || !text)) { await this.plain(event, TEXT.unsupported, 'unsupported', link.id); await this.finish(batchIds); return; }
      const eligible: CompanyOption[] = await this.links.eligibleCompanies(link.id, link.userId);
      if (!eligible.length) {
        const linked = await this.links.hasLinkedCompanies(link.id, link.userId);
        await this.plain(event, linked ? TEXT.noNeroAccess : TEXT.noCompany, linked ? 'no-nero-access' : 'no-company', link.id);
        await this.finish(batchIds); return;
      }
      // resumeOrOpen também seleciona automaticamente quando só resta uma empresa elegível.
      // Essa transição precisa tratar a mídia pendente como a seleção explícita.
      const [awaiting] = eligible.length === 1 ? await this.database.db.select().from(neroConversations)
        .where(and(eq(neroConversations.linkId, link.id), eq(neroConversations.status, 'AWAITING_COMPANY'))).limit(1) : [];
      const selectionBatch = awaiting && !buttonId && !wahaControl ? controlBatch ?? await this.collectBurst(event) : null;
      const picked = awaiting && (buttonId || selectionBatch?.length === 1)
        ? this.pickCompany(event, awaiting, eligible, buttonId ? null : event.messageText, buttonId) : null;
      // Posição obsoleta não é escolha: segue como texto e é recusada quando a conversa for retomada.
      const selection = picked === STALE_COMPANY_CHOICE ? null : picked;
      const deferAudioSelection = Boolean(awaiting && selectionBatch?.length === 1 && event.messageType === 'audio');
      // Se esta entrada é a própria escolha, seu marcador acompanha o UPDATE de autoativação.
      let conversation = await this.conversations.resumeOrOpen(link, eligible, new Date(), { eventId: selection ? event.id : undefined, defer: deferAudioSelection });
      let automaticallySelected = awaiting?.id === conversation.id && conversation.status === 'ACTIVE';
      if (command) await this.handleWahaCommand(event, link, conversation, eligible, command);
      else if (bareControl && await this.refuseBareControl(event, link, conversation)) { /* recusa segura enviada; nada foi gravado */ }
      else if (buttonId) {
        if (automaticallySelected && resolveCompany(eligible, { text: null, buttonId })) {
          await this.respondAfterSelection(event, link, conversation, eligible, batchIds);
        } else await this.handleButton(event, link, conversation, eligible, buttonId);
      }
      else {
        const batch = selectionBatch ?? controlBatch ?? await this.collectBurst(event);
        batchIds = [...new Set([event.id, ...eventIds(batch)])];
        const ready = await this.transcribeBatch(token ? batch.filter((item) => item.id !== event.id) : batch, link, conversation);
        if (deferAudioSelection && conversation.status === 'AWAITING_COMPANY') {
          const spoken = ready.length === 1 ? this.pickCompany(ready[0], conversation, eligible, ready[0].messageText, null) : null;
          const spokenChoice = spoken !== STALE_COMPANY_CHOICE ? spoken : null;
          const active = await this.conversations.selectCompany(conversation.id, eligible[0], spokenChoice ? ready[0].id : undefined);
          if (active) { conversation = active; automaticallySelected = true; }
        }
        if (ready.length) {
          const choice = automaticallySelected && ready.length === 1 && !isMediaEvent(ready[0])
            ? this.pickCompany(ready[0], conversation, eligible, ready[0].messageText, null) : null;
          // A posição que o usuário viu não vale mais (a empresa saiu da lista): nunca vira outra empresa.
          if (choice === STALE_COMPANY_CHOICE) {
            // A conversa já está ativa na única empresa restante: a resposta diz qual é, em vez de deixar o usuário adivinhar.
            const remaining = eligible.find((company) => company.companyLinkId === conversation.companyLinkId) ?? eligible[0];
            await this.say(ready[0], link, conversation, `Essa escolha não está mais disponível. Agora só a ${bold(remaining.tradeName)} está disponível; me diga o que precisa nela.`, `nero:${ready[0].id}`, { finishEvents: batchIds });
          }
          else if (choice) await this.respondAfterSelection(ready[0], link, conversation, eligible, batchIds);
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
    const rows = await (tx ? query.for(lock) : query);
    return rows.filter(isResolvedInboxEvent);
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
      const choice = hasRequest && texts.length === 1 ? this.pickCompany(last, conversation, eligible, texts[0], null) : null;
      // WAHA: a posição que o usuário viu não vale mais. Nova lista, sem tratar o número como outra empresa nem como pedido.
      if (choice === STALE_COMPANY_CHOICE) return this.askCompany(last, link, conversation, eligible, batchIds, TEXT.staleCompany);
      if (choice) {
        const active = await this.conversations.selectCompany(conversation.id, choice, last.id);
        if (active) return this.respondAfterSelection(last, link, active, eligible, batchIds);
      }
      const saved = await this.appendTurn(conversation.id, current);
      if (saved) return this.askCompany(saved, link, conversation, eligible, batchIds);
      return;
    }

    const pending = await this.actions.pending(conversation.id);
    // Em WAHA nenhum texto genérico confirma ou cancela: só o comando com a referência da proposta (tratado antes do modelo).
    const legacyText = !isWahaEvent(last);
    // "sim"/"cancelar" digitados só valem quando a última fala do Nero é a própria proposta pendente.
    const answersProposal = pending && legacyText ? await this.lastSpeechIs(conversation.id, pending.summaryText) : false;
    if (legacyText && texts.length === 1 && CONFIRM_TEXT.test(texts[0])) {
      if (pending && answersProposal) return this.confirmAction(last, link, conversation, eligible, pending.id, batchIds);
      if (!pending) {
        // Proposta que venceu: "sim" digitado logo depois dela recebe o aviso de expiração, não vai ao modelo.
        const latest = await this.actions.latest(conversation.id);
        if (latest?.status === 'EXPIRED' && await this.lastSpeechIs(conversation.id, latest.summaryText)) return this.say(last, link, conversation, TEXT.expired, `nero:${last.id}`);
        if (/^(?:confirmo|confirma|confirmar)[.!]*$/i.test(texts[0])) return this.say(last, link, conversation, TEXT.noPending, `nero:${last.id}`);
      }
    }
    if (legacyText && pending && answersProposal && texts.length === 1 && CANCEL_TEXT.test(texts[0])) return this.cancelAction(last, link, conversation, pending.id);
    // WAHA: resposta digitada do vocabulário fechado, sozinha na rajada e com proposta pendente (as demais condições, em 5.4).
    if (isWahaEvent(last) && current.length === 1 && last.messageType === 'text' && !isMediaEvent(last)) {
      const verb = typedDecision(texts[0]);
      if (verb && pending) return this.handleTypedDecision(last, link, conversation, eligible, pending, verb, batchIds);
    }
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

  private async askCompany(event: Event, link: Link, conversation: Conversation, eligible: CompanyOption[], batchIds?: string[], prefix?: string) {
    const question = companyQuestion(eligible, isWahaEvent(event) ? 'TEXT' : 'BUTTONS', prefix);
    return this.say(event, link, conversation, question.body, `nero-company:${event.id}`, { buttons: question.buttons, finishEvents: batchIds, companySnapshot: question.snapshot });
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
      confirmation: isWahaEvent(event) ? 'POLL' : undefined,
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
        if (isWahaEvent(event)) await this.say(event, link, conversation, result.outcome.summary, key, { proposal: { actionId: result.outcome.actionId }, documents: result.documents, finishEvents: batchIds });
        else {
          await this.say(event, link, conversation, result.outcome.summary, key, {
            buttons: actionButtons(result.outcome.actionId), documents: result.documents, finishEvents: batchIds,
          });
        }
      } catch (error) {
        if (await this.hasProposalReply(event, conversation.id, result.outcome.actionId)) {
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

  /**
   * WAHA, último recurso: gera a referência, grava o hash e enfileira o texto com os comandos no mesmo commit. A colisão do
   * índice único desfaz a transação inteira e tenta outra referência (até cinco gerações); outro erro, ou o fim das gerações, sobe.
   */
  private async sayWahaCodeFallback(event: Event, link: Link, conversation: Conversation, body: string, key: string, actionId: string) {
    for (let generation = 1; ; generation += 1) {
      try {
        const sent = await this.say(event, link, conversation, body, key, { codeFallback: { actionId, reference: newWahaActionReference() } });
        this.logger.log({ event: 'waha_poll_code_fallback', actionId });
        return sent;
      } catch (error) {
        if (!isReferenceCollision(error) || generation >= MAX_REFERENCE_GENERATIONS) throw error;
      }
    }
  }

  /** Voto ilegível, enquete não reconhecida ou resposta digitada fora das condições: reapresenta a MESMA proposta. Código só no último recurso. */
  private async representProposal(event: Event, link: Link, conversation: Conversation, action: { id: string; summaryText: string | null; confirmationTokenHash: string | null }, prefix: string) {
    const key = replyKey(event.id);
    const body = [prefix, action.summaryText ?? ''].filter(Boolean).join('\n\n');
    const polls = await this.outbound.proposalPolls(action.id);
    try {
      if (polls.total < MAX_PROPOSAL_POLLS && !polls.failed) return await this.say(event, link, conversation, body, key, { proposal: { actionId: action.id } });
      // Com o código já enviado, não se manda outro: o usuário usa o que recebeu.
      if (action.confirmationTokenHash) return await this.say(event, link, conversation, TEXT.useSentCommand, key);
      return await this.sayWahaCodeFallback(event, link, conversation, body, key, action.id);
    } catch (error) {
      if (error instanceof ProposalUnavailableError) return this.say(event, link, conversation, TEXT.expired, key);
      throw error;
    }
  }

  /** Decisão WAHA (voto na enquete ou comando com código): escopo conversa + empresa + usuário + ativação; qualquer falha é recusa segura, sem efeito. */
  private async handleWahaCommand(event: Event, link: Link, conversation: Conversation, eligible: CompanyOption[], command: StoredWahaCommand) {
    const stale = () => this.say(event, link, conversation, TEXT.stale, replyKey(event.id));
    if (conversation.status !== 'ACTIVE' || !conversation.companyId || conversation.activationId !== event.activationId) return stale();
    const scope = { conversationId: conversation.id, companyId: conversation.companyId, userId: link.userId };
    const action = command.kind === 'REFERENCE'
      ? await this.actions.byReference(command.hash, scope)
      : await this.actions.byPoll(command.pollMessageId, { ...scope, connectionId: event.connectionId, activationId: event.activationId!, linkId: link.id, recipientId: event.senderId });
    if (!action) {
      if (command.kind === 'REFERENCE') return stale();
      // Enquete que não é de nenhuma proposta deste contexto: com proposta pendente, reapresenta a que vale; sem ela, é recusa segura.
      const pending = await this.actions.pending(conversation.id);
      if (!pending) return stale();
      this.logger.log({ event: 'waha_poll_vote_unmatched', actionId: pending.id });
      return this.representProposal(event, link, conversation, pending, TEXT.pollUnknown);
    }
    if (command.kind === 'POLL_VOTE_FAILED') {
      const open = action.status === 'AWAITING_CONFIRMATION' && action.confirmationExpiresAt !== null && action.confirmationExpiresAt > new Date();
      this.logger.log({ event: 'waha_poll_vote_failed', actionId: action.id, open });
      if (open) return this.representProposal(event, link, conversation, action, TEXT.voteFailed);
      return this.say(event, link, conversation, action.status === 'AWAITING_CONFIRMATION' || action.status === 'EXPIRED' ? TEXT.expired : TEXT.stale, replyKey(event.id));
    }
    const key = `nero-action:${action.id}:${event.id}`;
    if (command.verb === 'CONFIRMAR') return this.confirmAction(event, link, conversation, eligible, action.id, [event.id]);
    if (action.status === 'EXECUTED') return this.say(event, link, conversation, TEXT.already, key);
    const closed = command.verb === 'CANCELAR'
      ? await this.actions.reject(action.id, conversation.id, link.userId, { unexpired: true })
      : await this.actions.supersede(action.id, conversation.id, link.userId, { unexpired: true });
    if (!closed) return this.say(event, link, conversation, action.status === 'AWAITING_CONFIRMATION' || action.status === 'EXPIRED' ? TEXT.expired : TEXT.stale, key);
    if (command.verb === 'CANCELAR') {
      await this.conversations.append(conversation.id, [{ role: 'TOOL', content: 'Usuário cancelou a proposta. Nada foi gravado.', source: 'SYSTEM' }]);
      return this.say(event, link, conversation, TEXT.canceled, key);
    }
    await this.conversations.append(conversation.id, [{ role: 'USER', content: 'Quero corrigir a proposta.', source: 'TEXT', inboxEventId: event.id }]);
    return this.respond(event, link, conversation, eligible, [event.id], 'O usuário pediu para corrigir a proposta. Pergunte o que ele quer mudar e depois prepare uma nova proposta completa.');
  }

  /** CONFIRMAR/CORRIGIR/CANCELAR sem código válido: com proposta pendente, reapresenta a proposta (sem modelo, sem gravar); sem ela, é texto comum. */
  private async refuseBareControl(event: Event, link: Link, conversation: Conversation) {
    if (conversation.status !== 'ACTIVE') return false;
    const pending = await this.actions.pending(conversation.id);
    if (!pending) return false;
    await this.representProposal(event, link, conversation, pending, TEXT.usePoll);
    return true;
  }

  private typedScope(event: Event, link: Link, conversation: Conversation) {
    return { connectionId: event.connectionId, activationId: event.activationId!, linkId: link.id, recipientId: event.senderId,
      conversationId: conversation.id, companyId: conversation.companyId!, userId: link.userId };
  }

  /** Resposta digitada do vocabulário fechado: decide só sob as condições de 5.4; fora delas, reapresenta a proposta. */
  private async handleTypedDecision(event: Event, link: Link, conversation: Conversation, eligible: CompanyOption[], pending: { id: string; summaryText: string | null; confirmationTokenHash: string | null }, verb: WahaVerb, batchIds: string[]) {
    if (!conversation.companyId || conversation.activationId !== event.activationId) return this.say(event, link, conversation, TEXT.stale, replyKey(event.id));
    const check = await this.actions.typedDecisionCheck(pending.id, this.typedScope(event, link, conversation),
      { occurredAt: event.providerOccurredAt ?? event.receivedAt, quote: storedQuote(event.payload) });
    if (check !== 'OK') {
      this.logger.log({ event: 'waha_typed_decision_refused', actionId: pending.id, reason: check });
      return this.representProposal(event, link, conversation, pending, TEXT.usePoll);
    }
    if (verb === 'CONFIRMAR') return this.confirmAction(event, link, conversation, eligible, pending.id, batchIds);
    const key = `nero-action:${pending.id}:${event.id}`;
    if (verb === 'CANCELAR') {
      if (!await this.actions.reject(pending.id, conversation.id, link.userId, { unexpired: true })) return this.say(event, link, conversation, TEXT.expired, key);
      await this.conversations.append(conversation.id, [{ role: 'TOOL', content: 'Usuário cancelou a proposta. Nada foi gravado.', source: 'SYSTEM' }]);
      return this.say(event, link, conversation, TEXT.canceled, key);
    }
    if (!await this.actions.supersede(pending.id, conversation.id, link.userId, { unexpired: true })) return this.say(event, link, conversation, TEXT.expired, key);
    await this.conversations.append(conversation.id, [{ role: 'USER', content: 'Quero corrigir a proposta.', source: 'TEXT', inboxEventId: event.id }]);
    return this.respond(event, link, conversation, eligible, batchIds, 'O usuário pediu para corrigir a proposta. Pergunte o que ele quer mudar e depois prepare uma nova proposta completa.');
  }

  /** Escolha de empresa por canal: Meta resolve contra a lista atual; WAHA contra o snapshot apresentado. */
  private pickCompany(event: Event, conversation: Conversation | undefined, eligible: CompanyOption[], text: string | null, buttonId: string | null): WahaCompanyChoice {
    if (!isWahaEvent(event)) return resolveCompany(eligible, { text, buttonId });
    return resolveWahaCompany(conversation?.companyOptions ?? null, eligible, text);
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
    if (result.status === 'RETRYABLE') return this.say(event, link, conversation, isWahaEvent(event) ? TEXT.retryWaha : TEXT.retry, key);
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
